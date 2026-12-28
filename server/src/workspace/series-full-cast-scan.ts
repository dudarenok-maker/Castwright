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
import { dirname, join, relative, resolve, sep } from 'node:path';
import { BOOKS_ROOT, bookDirByDisplay, castJsonPath, ensureWorkspace, stateJsonPath } from './paths.js';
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
  character: FullCastCharacter;
}

interface CastJson {
  characters?: FullCastCharacter[];
}

export interface SeriesScanOptions {
  /** Called for a book whose files cannot be read, which the walk then passes over. Without it
      the walk throws. */
  onUnreadable?: (bookDir: string, err: unknown) => void;
}

function listDirs(path: string): string[] {
  if (!existsSync(path)) return [];
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }
}

/* Walk the books/ tree and return every confirmed character whose owning
   book shares the supplied (author, series) pair — full cast.json fidelity.
   `excludeBookId` drops one book (typically the anchor the caller already
   holds). Standalones are skipped. */
export async function scanSeriesFullCharacters(
  author: string,
  series: string,
  opts: SeriesScanOptions & { excludeBookId?: string } = {},
): Promise<SeriesFullCastEntry[]> {
  ensureWorkspace();
  const out: SeriesFullCastEntry[] = [];
  const readBook = async (bookDir: string): Promise<void> => {
    const state = await readStateJsonWithRecovery(stateJsonPath(bookDir));
    if (!state || !state.castConfirmed) return;
    if (state.isStandalone === true) return;
    if (state.author !== author || state.series !== series) return;
    if (opts.excludeBookId && state.bookId === opts.excludeBookId) return;
    const cast = await readJson<CastJson>(castJsonPath(bookDir));
    if (!cast?.characters?.length) return;
    for (const c of cast.characters) {
      if (!c.id) continue;
      out.push({ bookId: state.bookId, bookTitle: state.title, character: c });
    }
  };
  for (const authorName of listDirs(BOOKS_ROOT)) {
    for (const seriesName of listDirs(join(BOOKS_ROOT, authorName))) {
      for (const titleName of listDirs(join(BOOKS_ROOT, authorName, seriesName))) {
        const bookDir = join(BOOKS_ROOT, authorName, seriesName, titleName);
        try {
          await readBook(bookDir);
        } catch (err) {
          if (!opts.onUnreadable) throw err;
          opts.onUnreadable(bookDir, err);
        }
      }
    }
  }
  return out;
}

/* Convenience: resolve (author, series) for a bookId and return its
   series-mates' full casts, excluding the book itself. Returns [] when
   the bookId isn't in the library or its book is a standalone (a
   standalone is in no series, so it has no series-mates to aggregate). */
export async function scanSeriesFullCharactersForBookId(
  bookId: string,
  opts: SeriesScanOptions = {},
): Promise<SeriesFullCastEntry[]> {
  const resolved = await findAuthorSeriesForBookId(bookId);
  if (!resolved) return [];
  return scanSeriesFullCharacters(resolved.author, resolved.series, {
    ...opts,
    excludeBookId: bookId,
  });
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

/* The author and series folder of a book folder. */
const seriesFolderOf = (bookDir: string): string => dirname(resolve(bookDir)).toLowerCase();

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
