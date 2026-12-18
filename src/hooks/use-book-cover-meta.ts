/* Plan 302 Task 11 (#4013) — the cover of the book being analysed.

   The library entry, when hydrated, seeds the URL. `getCoverMeta` then answers
   for the book; the hook asks again every 4 s only while the import's
   background cover search is still running, and gives up after 2 minutes. */

import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { useAppSelector } from '../store';

const POLL_MS = 4_000;
const GIVE_UP_MS = 120_000;

export function useBookCoverMeta(bookId: string | null): {
  coverImageUrl: string | null;
  searching: boolean;
} {
  const seeded = useAppSelector(
    (s) => s.library?.books.find((b) => b.bookId === bookId)?.coverImageUrl ?? null,
  );
  const [meta, setMeta] = useState<{
    bookId: string;
    coverImageUrl: string | null;
    searching: boolean;
  } | null>(null);

  useEffect(() => {
    if (!bookId) return;
    let stopped = false;
    // Until a read succeeds the search state is unknown, so ask again.
    let searching = true;
    let next: ReturnType<typeof setTimeout> | undefined;

    async function poll(id: string) {
      try {
        const answer = await api.getCoverMeta(id);
        if (stopped) return;
        searching = answer.searching;
        setMeta({ bookId: id, coverImageUrl: answer.coverImageUrl, searching });
      } catch {
        /* A failed read says nothing new: an unknown or running search is asked again. */
        if (stopped) return;
      }
      if (searching) next = setTimeout(() => void poll(id), POLL_MS);
    }

    const giveUp = setTimeout(() => {
      stopped = true;
      clearTimeout(next);
      setMeta((m) => m && { ...m, searching: false });
    }, GIVE_UP_MS);
    void poll(bookId);

    return () => {
      stopped = true;
      clearTimeout(next);
      clearTimeout(giveUp);
    };
  }, [bookId]);

  const answer = meta?.bookId === bookId ? meta : null;
  return {
    coverImageUrl: answer ? answer.coverImageUrl : seeded,
    searching: answer?.searching ?? false,
  };
}
