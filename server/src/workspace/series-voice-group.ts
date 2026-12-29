/* Who shares one series voice (#4948). Taken out of the series rebaseline
   (voice-override-linked.ts), and used by every other series voice write for the
   "Don't reuse" separation and "Not the same character": `inGroup` for the rebaseline's group, `declineApart`
   for two rows that must not share a voice, and `apartFromOrigin` for a write
   that starts at one row (a design, the drawer's Save, a pick). */

import { join, resolve } from 'node:path';
import type { CharacterOutput } from '../handoff/schemas.js';
import { declinesVoice } from '../store/declined-voice.js';
import { buildCastResolver } from '../store/cast-resolve.js';
import { qwenStorageKey } from '../tts/voice-mapping.js';
import { normaliseNameKey } from '../util/safe-id.js';
import { asRejoining, hasSlot, voiceLinkId, type BorrowableRow } from './borrowed-voice-link.js';
import { loadCastIdHistory } from '../store/cast-id-history.js';
import { BOOKS_ROOT, castJsonPath } from './paths.js';
import { listDirsStrict } from './scan-blind.js';
import { isDeclineSeparatedVoiceSync, readSplitFromSync } from './separated-voices.js';
import { readJson } from './state-io.js';
import { readBookId } from './voice-uuid-fork.js';

/** The fields the group decision reads. */
export type GroupRow = Pick<CharacterOutput, 'id' | 'name' | 'aliases'> & {
  voiceId?: string;
  voiceUuid?: string;
  notLinkedTo?: Array<{ bookId: string; characterId: string }>;
  declinedVoiceFrom?: string[];
  declinedVoiceUuids?: string[];
};

export interface GroupSource<T extends GroupRow> {
  row: T;
  bookId: string;
  /** `declinerUuidsOf` the source book and its series-mates, read once before the walk. */
  declinerUuids: ReadonlySet<string>;
}

const BUCKET_IDS = new Set(['unknown-male', 'unknown-female', 'narrator']);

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

/* Is either row marked "Not the same character" as the other? */
function markedDifferent<T extends GroupRow>(source: GroupSource<T>, cand: T, candBookId: string): boolean {
  return notLinkedToPair(source.row, candBookId, cand.id) || notLinkedToPair(cand, source.bookId, source.row.id);
}

/* Is a candidate (in `candBookId`, among that book's `rows`) in the source's rebaseline
   group? `canonicalVoiceId` is the source's write key; `splitChain` is `splitChainTest`'s answer. */
export function inGroup<T extends GroupRow>(
  source: GroupSource<T> & {
    canonicalVoiceId: string;
    linkIdOf: (row: T, rows: T[]) => string;
    splitChain?: SplitTest;
  },
  cand: T,
  candBookId: string,
  rows: T[],
): boolean {
  if (!source.splitChain?.(cand as ChainRow, candBookId) && declineApart(source, cand, candBookId)) return false;
  /* #6604: "Not the same character" also counts for two rows on one write key. */
  if (markedDifferent(source, cand, candBookId)) return false;
  if (source.linkIdOf(cand, rows) === source.canonicalVoiceId) return true; // shared write key
  if (BUCKET_IDS.has(cand.id) || BUCKET_IDS.has(source.row.id)) return false;
  return intersects(tokensFor(cand), tokensFor(source.row));
}

/* Cross-book match key, shared with plan-94 series-prior dedup +
   cast-series-patch. Plan 219 moved it to the Unicode-exact `normaliseNameKey`
   (was `[^a-z0-9]`, which erased Cyrillic). */
function tokensFor(c: GroupRow): Set<string> {
  const out = new Set<string>();
  for (const s of [c.name, ...(c.aliases ?? [])]) {
    const t = normaliseNameKey(s);
    if (t) out.add(t);
  }
  return out;
}

function intersects(a: Set<string>, b: Set<string>): boolean {
  for (const t of a) if (b.has(t)) return true;
  return false;
}

export function notLinkedToPair(c: Pick<GroupRow, 'notLinkedTo'>, otherBookId: string, otherCharacterId: string): boolean {
  return (c.notLinkedTo ?? []).some((p) => p.bookId === otherBookId && p.characterId === otherCharacterId);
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
  if (!uuid || !(row.declinedVoiceFrom?.length || isDeclineSeparatedVoiceSync(uuid, false))) return () => false;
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

/* The test a series voice write applies to each row before it reads or writes it: the
   row is marked "Not the same character" as the origin in either row (#6604), or kept
   apart from it (`keepsApart`), or it has no Qwen slot of its own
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
  const pickedKey = voiceLinkId(asRejoining(picked), home.rows);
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
    /** `no`: somebody else. `apart`: the same person, kept apart by "Don't reuse". */
    membership(cand: ChainRow, book: GroupBook): 'in' | 'apart' | 'no' {
      const candBookId = book.bookId as string;
      if (notLinkedToPair(picked, candBookId, cand.id) || notLinkedToPair(cand, source.bookId, picked.id)) return 'no';
      const same =
        voiceLinkId(asRejoining(cand), book.rows) === pickedKey ||
        (!BUCKET_IDS.has(cand.id) && intersects(tokensFor(cand), tokensFor(picked))) ||
        leadsTo(cand, picked) ||
        leadsTo(picked, cand);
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
