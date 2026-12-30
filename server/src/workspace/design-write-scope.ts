/* Plan 317 part 4, "a design does not give her voice to Bob either" (#6609): must the save after a
   design write her row only, not every row with her voice id?

   Asked before the design starts, with the row as the route read it (`readRowForDesign`). The reads
   take no lock: the answer only makes a write smaller, so a stale one cannot reach more rows. */

import { join, resolve } from 'node:path';
import { qwenStorageKey } from '../tts/voice-mapping.js';
import {
  asRejoining,
  borrowsVoiceLink,
  hasSlot,
  voiceLinkId,
  type BorrowableRow,
} from './borrowed-voice-link.js';
import { BOOKS_ROOT, castJsonPath } from './paths.js';
import { samePerson } from './same-person.js';
import { listDirsStrict } from './scan-blind.js';
import { sourceChain, type ChainRow } from './series-voice-group.js';
import { readJson } from './state-io.js';
import { readBookId, readBookState } from './voice-uuid-fork.js';

type SeriesFilter = { author: string; series: string };

interface Book {
  dir: string;
  bookId: string;
  rows: ChainRow[];
}

/* The books the save would write: her own, and with a series every confirmed book of it. A folder
   that cannot be listed throws ScanBlindError. A cast that cannot be read is left out: the save
   cannot write that book either. */
async function booksInScope(home: Book, seriesFilter: SeriesFilter | undefined): Promise<Book[]> {
  const out = [home];
  if (!seriesFilter) return out;
  for (const author of listDirsStrict(BOOKS_ROOT)) {
    for (const series of listDirsStrict(join(BOOKS_ROOT, author))) {
      for (const title of listDirsStrict(join(BOOKS_ROOT, author, series))) {
        const dir = resolve(BOOKS_ROOT, author, series, title);
        if (dir === home.dir) continue;
        try {
          const state = await readBookState(dir);
          if (!state?.castConfirmed || state.isStandalone === true) continue;
          if (state.author !== seriesFilter.author || state.series !== seriesFilter.series) continue;
          const cast = await readJson<{ characters?: ChainRow[] }>(castJsonPath(dir));
          if (cast?.characters?.length)
            out.push({ dir, bookId: state.bookId ?? '', rows: cast.characters });
        } catch (e) {
          console.warn(`[design-write-scope] skipping unreadable book in ${dir}: ${(e as Error).message}`);
        }
      }
    }
  }
  return out;
}

export async function designWritesRowOnly(
  bookDir: string,
  row: BorrowableRow & { name?: string; aliases?: string[] },
  seriesFilter: SeriesFilter | undefined,
): Promise<boolean> {
  const self = row as ChainRow;
  /* She shares that voice on purpose: a one-row write would take her off the share. */
  if (self.sharedVoiceId && self.sharedVoiceId === self.voiceId) return false;
  const linkId = self.voiceId ?? self.id;
  const link = self.matchedFrom;
  const ownVoiceMayDiffer = !!link?.bookId && !!link.characterId && hasSlot(self);
  if (linkId === self.id && !ownVoiceMayDiffer) return false;

  const dir = resolve(bookDir);
  const rows =
    (await readJson<{ characters?: ChainRow[] }>(castJsonPath(dir)))?.characters ?? [];
  const bookId = (await readBookId(dir)) ?? '';
  const chain = await sourceChain({ row: self, bookId, bookDir: dir, rows });

  /* She is linked and her voice is her own. The same file means it came through the link. */
  if (ownVoiceMayDiffer) {
    const source = chain.chainOf({ row: self, bookId })[0]?.row as ChainRow | undefined;
    if (!source || qwenStorageKey(source, source.id) !== qwenStorageKey(self, self.id)) return true;
  }

  /* The voice id is somebody else's. */
  if (linkId === self.id) return false;
  const origin = { row: self, bookId, linkId: voiceLinkId(asRejoining(self), rows) };
  for (const book of await booksInScope({ dir, bookId, rows }, seriesFilter)) {
    for (const other of book.rows) {
      if (book.dir === dir && other.id === self.id) continue;
      if ((other.voiceId ?? other.id) !== linkId || borrowsVoiceLink(other, book.rows)) continue;
      const candidate = {
        row: other,
        bookId: book.bookId,
        linkId: voiceLinkId(asRejoining(other), book.rows),
      };
      if (!samePerson(origin, candidate, chain.chainOf)) return true;
    }
  }
  return false;
}
