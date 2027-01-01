/* GET /api/books/:bookId/series-cast

   Returns the full cast of every OTHER confirmed book that shares the
   target book's (author, series) pair — full cast.json fidelity (lines,
   voiceStyle, overrideTtsVoices, ttsEngine, voiceId, color, …), the same
   shape `getBookState` returns for the open book.

   Powers the "Rebaseline the series" modal's whole-series aggregation:
   the modal merges these SIBLING characters onto the anchor book's own
   cast (one row per person, src/lib/merge-series-cast.ts) so a
   character who appears only in a later volume is still selectable, and
   principal-cast line counts reflect the series total — not just one
   representative book.

   Thin wrapper around scanSeriesFullCharactersForBookId(). The target
   book itself, standalones, unconfirmed casts, and books in a different
   series are excluded by the underlying scan. Returns 200 with an empty
   list for a book outside any series so the modal can degrade to its
   anchor-only cast instead of treating it as an error.

   `unreadableBooks` (#6601) holds the titles of the books that are, or may
   be, in the series and cannot be read, so the modal can name them. */

import { Router } from 'express';
import type { Request, Response } from '../http.js';
import { scanSeriesFullCharactersForBookId } from '../workspace/series-full-cast-scan.js';
import { requestFailureMessageFs } from '../workspace/file-lock.js';
import type { CastCharacter } from '../tts/synthesise-chapter.js';
import { castAsRendered } from '../tts/cast-as-rendered.js';
import { createWorkspaceCastLoader } from '../tts/hydrate-reused-voice-workspace.js';
import { stateLanguage } from '../workspace/voice-uuid-fork.js';

export const seriesCastRouter = Router();

seriesCastRouter.get('/:bookId/series-cast', async (req: Request, res: Response) => {
  const { bookId } = req.params;
  if (!bookId) return res.status(400).json({ error: 'bookId is required.' });

  try {
    const { records, unreadable } = await scanSeriesFullCharactersForBookId(bookId);
    /* Titles only: a book's folder and error stay in the log. */
    const unreadableBooks = [...new Set(unreadable.map((b) => b.bookTitle))].sort();
    /* Tag each character with its source book so a future consumer can
       show provenance; the modal only needs the character fields. */
    const byBook = new Map<string, typeof records>();
    for (const r of records) byBook.set(r.bookId, [...(byBook.get(r.bookId) ?? []), r]);
    /* #6259 — with the voices a render gives them, like the open book's own rows. */
    const load = createWorkspaceCastLoader({ failClosed: true });
    const books = [...byBook.values()].map(async (book) => {
      const rows = await castAsRendered(book.map((r) => r.character as unknown as CastCharacter), load);
      /* #7053 - absent when the book sets none: JSON drops an undefined value. */
      const sourceBookLanguage = stateLanguage(book[0].bookState);
      return rows.map((c) => ({
        ...c,
        sourceBookId: book[0].bookId,
        sourceBookTitle: book[0].bookTitle,
        sourceBookLanguage,
      }));
    });
    const characters = (await Promise.all(books)).flat();
    return res.json({ characters, unreadableBooks });
  } catch (e) {
    console.error('[series-cast] scan failed', e);
    return res.status(500).json({ error: requestFailureMessageFs(e, (e as Error).message || 'Series cast scan failed.') });
  }
});
