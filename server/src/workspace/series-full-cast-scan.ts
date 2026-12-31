/* Full-fidelity series cast scan (plan 108 follow-up — the rebaseline
   modal's "aggregate the WHOLE series, not just one book" enhancement).

   Distinct from `series-cast-scan.ts`, which projects every confirmed
   character down to the thin `LibraryCastCharacter` shape (id / name /
   role / voiceId / aliases / attributes / gender / ageRange) for the
   analyzer prompt + the continuity-link picker. The rebaseline modal
   needs the SAME fields `getBookState` returns for the open book —
   `lines` (principal-cast selection), `voiceStyle` (persona reuse),
   `overrideTtsVoices` + `ttsEngine` (skip-already-approved), `voiceId`
   (the series-override write key), `color`/`attributes` (avatar + hint).
   So this scan passes each cast.json character through VERBATIM rather
   than narrowing it; the cast.json on disk is the contract, not us.

   Single-series scoped exactly like `scanSeriesCharacters`: confirmed
   casts only, standalones excluded (a standalone's cast isn't series
   continuity), and a different series under the same author is excluded.
   The target book is excluded by `scanSeriesFullCharactersForBookId` so
   the caller can merge these SIBLING characters onto the anchor book's
   own cast without double-counting it. */

import { existsSync, readdirSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import {
  BOOKS_ROOT,
  bookDirByDisplay,
  castJsonPath,
  ensureWorkspace,
  stateJsonPath,
} from './paths.js';
import { readSavedVoices } from './saved-voices.js';
import { assertBookDirStillThere, beginMoveGuard, listDirsStrict, ScanBlindError } from './scan-blind.js';
import type { BookStateJson } from './scan.js';
import { readJson } from './state-io.js';
import { readStateJsonWithRecovery } from './state-migrate.js';
import { findAuthorSeriesForBookId } from './series-cast-scan.js';

/* A cast.json character carried through with every field intact. Typed
   open (a record with a required id) because the fields the modal reads
   live in the OpenAPI `Character` schema on the frontend, not here —
   re-declaring them would just drift from cast.json. */
export type FullCastCharacter = Record<string, unknown> & { id: string };

export interface SeriesFullCastEntry {
  bookId: string;
  bookTitle: string;
  /** For server-side writes and checks, never for a response. */
  bookDir: string;
  character: FullCastCharacter;
}

interface CastJson {
  characters?: FullCastCharacter[];
}

/** A book of the series, or one that may be, whose state.json or cast.json cannot be read,
    or holds nothing usable.
    `untitled`: its title is not known, so `bookTitle` is its folder's name.
    `rows`: its characters, when only its state.json is damaged; without them it may hold any voice.
    `bookDir` and `error` are for the log, never for a response. */
export interface UnreadableBook {
  bookTitle: string;
  bookDir: string;
  error: unknown;
  untitled?: true;
  rows?: FullCastCharacter[];
}

export interface SeriesFullCastScan {
  records: SeriesFullCastEntry[];
  unreadable: UnreadableBook[];
  /** Books whose cast does not parse and that a rebaseline never reaches, so it does not name
      them, but whose rows may already be on a shared voice: those of the series whose cast is not
      confirmed, and those whose series name is spelled differently. */
  unconfirmed: UnreadableBook[];
  /** A folder where a book of the series may lie could not be listed. */
  blind: boolean;
}

function listDirs(path: string, unlisted: string[]): string[] {
  if (!existsSync(path)) return [];
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    unlisted.push(resolve(path).toLowerCase());
    return [];
  }
}

/* The author and series folder of a book folder. */
const seriesFolderOf = (bookDir: string): string => dirname(resolve(bookDir)).toLowerCase();

/* Walk the books/ tree and return every confirmed character whose owning
   book shares the supplied (author, series) pair — full cast.json fidelity.
   `excludeBookId` drops one book (typically the anchor the caller already
   holds). Standalones are skipped.

   A book that cannot be read never ends the walk. It is listed in `unreadable`
   when it is in this series, or may be: a damaged state.json says nothing about
   its series, so its folder decides, as in `scanSeriesBooksStrict`. A lost file
   counts as damaged: a confirmed book with no list of characters, and a state.json
   that names no book, or is gone while the cast is still there. A folder with
   neither file is a book not yet written, and is passed over. A book in the series'
   folder whose series name differs only as folder names do (case, spaces and dots at
   the ends) may share its voices, but no rebaseline reaches it when it can be read, so
   an unreadable one is listed with `unconfirmed` (#6712).

   This is the one answer to "which books of the series cannot be read": the re-voice
   window names them from it, and `unreadableSeriesBook` (voice-uuid-fork.ts) keeps
   their voice files from it. */
export async function scanSeriesFullCharacters(
  author: string,
  series: string,
  opts: { excludeBookId?: string } = {},
): Promise<SeriesFullCastScan> {
  ensureWorkspace();
  const records: SeriesFullCastEntry[] = [];
  const unreadable: UnreadableBook[] = [];
  const unconfirmed: UnreadableBook[] = [];
  const unlisted: string[] = [];
  const damagedStates: Array<{ bookDir: string; error: unknown }> = [];
  const respelled: UnreadableBook[] = [];
  const namedFolder = seriesFolderOf(bookDirByDisplay(author, series, 'book'));
  const seriesFolders = new Set([namedFolder]);
  /* A standalone is in no series, and every standalone shares one folder. */
  let askedIsStandalone = false;
  const logPassedOver = (bookDir: string, error: unknown): void =>
    console.warn(`[series-full-cast-scan] passed over an unreadable book: ${bookDir}`, error);

  const readBook = async (bookDir: string): Promise<void> => {
    const statePath = stateJsonPath(bookDir);
    let state: BookStateJson | null;
    try {
      state = await readStateJsonWithRecovery(statePath);
    } catch (error) {
      logPassedOver(bookDir, error);
      damagedStates.push({ bookDir, error });
      return;
    }
    if (typeof state?.bookId !== 'string') {
      if (existsSync(statePath) || existsSync(castJsonPath(bookDir))) {
        const error = new Error('state.json is missing or names no book');
        logPassedOver(bookDir, error);
        damagedStates.push({ bookDir, error });
      }
      return;
    }
    const excluded = !!opts.excludeBookId && state.bookId === opts.excludeBookId;
    if (state.isStandalone === true) {
      if (excluded) askedIsStandalone = true;
      return;
    }
    const exact = state.author === author && state.series === series;
    /* Another book's state.json can hold anything there, and must stop nobody. */
    const named = typeof state.author === 'string' && typeof state.series === 'string';
    if (!exact && !(named && seriesFolderOf(bookDirByDisplay(state.author, state.series, 'book')) === namedFolder)) return;
    if (exact) seriesFolders.add(seriesFolderOf(bookDir));
    if (excluded) return;
    try {
      const cast = await readJson<CastJson>(castJsonPath(bookDir));
      if (!state.castConfirmed) {
        /* #6597 -- waiting to be analysed again: the carryover must be a good one too (#6868). */
        if (!cast?.characters?.length) await readSavedVoices(bookDir, false);
        return;
      }
      if (!Array.isArray(cast?.characters)) {
        if (!existsSync(bookDir)) return; // renamed or removed mid-walk
        throw new Error('cast.json is missing or has no list of characters');
      }
      for (const c of exact ? cast.characters : []) {
        if (!c.id) continue;
        records.push({ bookId: state.bookId, bookTitle: state.title, bookDir, character: c });
      }
    } catch (error) {
      logPassedOver(bookDir, error);
      const book = { bookTitle: state.title, bookDir, error };
      (!exact ? respelled : state.castConfirmed ? unreadable : unconfirmed).push(book);
    }
  };
  for (const authorName of listDirs(BOOKS_ROOT, unlisted)) {
    for (const seriesName of listDirs(join(BOOKS_ROOT, authorName), unlisted)) {
      for (const titleName of listDirs(join(BOOKS_ROOT, authorName, seriesName), unlisted)) {
        await readBook(join(BOOKS_ROOT, authorName, seriesName, titleName));
      }
    }
  }
  if (askedIsStandalone) return { records, unreadable: [], unconfirmed: [], blind: false };
  /* Only now are all the folders of the series known. */
  unconfirmed.push(...respelled.filter((b) => seriesFolders.has(seriesFolderOf(b.bookDir))));
  for (const { bookDir, error } of damagedStates) {
    if (seriesFolders.has(seriesFolderOf(bookDir))) {
      /* #6597 -- with no rows in cast.json, the reuse carryover holds them. */
      const cast = await readJson<CastJson>(castJsonPath(bookDir))
        .then(async (c) => {
          if (c?.characters?.length) return c;
          const carried = await readSavedVoices<CastJson>(bookDir, false);
          return carried?.characters?.length ? carried : c;
        })
        .catch(() => null);
      const rows = Array.isArray(cast?.characters) ? cast.characters : undefined;
      unreadable.push({ bookTitle: basename(bookDir), bookDir, error, untitled: true, rows });
    }
  }
  const blind = unlisted.some((dir) => [...seriesFolders].some((f) => f === dir || f.startsWith(dir + sep)));
  return { records, unreadable, unconfirmed, blind };
}

/* Convenience: resolve (author, series) for a bookId and return its
   series-mates' full casts, excluding the book itself. Returns nothing when
   the bookId isn't in the library or its book is a standalone (a
   standalone is in no series, so it has no series-mates to aggregate). */
export async function scanSeriesFullCharactersForBookId(bookId: string): Promise<SeriesFullCastScan> {
  const resolved = await findAuthorSeriesForBookId(bookId);
  if (!resolved) return { records: [], unreadable: [], unconfirmed: [], blind: false };
  return scanSeriesFullCharacters(resolved.author, resolved.series, { excludeBookId: bookId });
}

export interface SeriesBook {
  bookDir: string;
  state: BookStateJson;
  characters: FullCastCharacter[];
}

/** A state.json that does not parse, with no usable backup, where the series' books are.
    `folder` is relative to the library, so it is safe to send. */
export class DamagedStateError extends Error {
  readonly folder: string;

  constructor(bookDir: string, cause: unknown) {
    const folder = relative(BOOKS_ROOT, bookDir).split(sep).join('/');
    super(`damaged state.json in ${folder}`, { cause });
    this.name = 'DamagedStateError';
    this.folder = folder;
  }
}

/* #4948 — every book of a series with its whole cast, unconfirmed ones included, for a
   walk whose answer decides a write: a folder that cannot be listed, or a cast that
   cannot be read, throws `ScanBlindError` (never "nobody there"). A damaged state.json
   says nothing about its series, so its folder decides: it throws `DamagedStateError`
   when that is a folder this series uses, and is passed over anywhere else. */
export async function scanSeriesBooksStrict(
  author: string,
  series: string,
  pickedBookDir: string,
): Promise<SeriesBook[]> {
  ensureWorkspace();
  const assertNoMove = beginMoveGuard();
  const out: SeriesBook[] = [];
  const damaged: Array<{ bookDir: string; cause: unknown }> = [];
  const seriesFolders = new Set(
    [pickedBookDir, bookDirByDisplay(author, series, 'book')].map(seriesFolderOf),
  );
  for (const authorName of listDirsStrict(BOOKS_ROOT)) {
    for (const seriesName of listDirsStrict(join(BOOKS_ROOT, authorName))) {
      for (const titleName of listDirsStrict(join(BOOKS_ROOT, authorName, seriesName))) {
        const bookDir = join(BOOKS_ROOT, authorName, seriesName, titleName);
        let state: BookStateJson | null;
        try {
          state = await readStateJsonWithRecovery(stateJsonPath(bookDir));
        } catch (e) {
          if (!(e instanceof SyntaxError)) throw e;
          damaged.push({ bookDir, cause: e });
          continue;
        }
        if (!state) {
          assertBookDirStillThere(bookDir);
          continue;
        }
        if (state.isStandalone === true || state.author !== author || state.series !== series) continue;
        let cast: CastJson | null;
        try {
          cast = await readJson<CastJson>(castJsonPath(bookDir));
        } catch (e) {
          throw new ScanBlindError(`cannot read the cast in ${bookDir}`, { cause: e, bookTitle: state.title });
        }
        seriesFolders.add(seriesFolderOf(bookDir));
        out.push({ bookDir, state, characters: (cast?.characters ?? []).filter((c) => !!c.id) });
      }
    }
  }
  assertNoMove();
  const blocking = damaged.find((d) => seriesFolders.has(seriesFolderOf(d.bookDir)));
  if (blocking) throw new DamagedStateError(blocking.bookDir, blocking.cause);
  return out;
}
