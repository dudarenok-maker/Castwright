/* #7012 — what a damaged book's card and table row offer: its own snapshots, by date. */

import { useCallback, useEffect, useState } from 'react';
import { api } from '../../lib/api';
import { IconRefresh } from '../../lib/icons';
import type { BackupSnapshot, LibraryBook, LibraryResponse } from '../../lib/types';
import { ConfirmDialog } from '../../modals/confirm-dialog';
import { useAppDispatch } from '../../store';
import { bookMetaActions } from '../../store/book-meta-slice';
import { libraryActions } from '../../store/library-slice';
import { notificationsActions } from '../../store/notifications-slice';
import {
  DAMAGED_BOOK_NOTE,
  DAMAGED_RESTORE_ANALYSIS_NOTE,
  libraryRowKey,
  NO_SNAPSHOT_NOTE,
  OTHER_IMPORT_MARK,
  OTHER_IMPORT_WARNING,
  restoreSnapshotLabel,
} from './library-status-ui';

const BUTTON =
  'rounded-full text-xs font-semibold px-4 py-1.5 min-h-[44px] fine-pointer:min-h-0 disabled:opacity-60';

const dateOf = (s: BackupSnapshot) => new Date(s.createdAt).toLocaleString();

export function DamagedBookActions({ book }: { book: LibraryBook }) {
  const dispatch = useAppDispatch();
  const { bookId, idFromFolder, folder } = book;
  /* Null until the server answers: "no snapshot" is said only for a real empty list. */
  const [snapshots, setSnapshots] = useState<BackupSnapshot[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [listOpen, setListOpen] = useState(false);
  const [asking, setAsking] = useState<BackupSnapshot | null>(null);
  const [restoring, setRestoring] = useState(false);

  const rereadLibrary = useCallback(async (): Promise<LibraryResponse | null> => {
    const library = await api.getLibrary().catch(() => null);
    if (library) dispatch(libraryActions.hydrate(library));
    return library;
  }, [dispatch]);

  const load = useCallback(async () => {
    setLoadError(null);
    setSnapshots(null);
    try {
      const list = await api.listBookBackups(bookId, idFromFolder, folder);
      setSnapshots([...list].sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
    } catch (e) {
      /* Not the damaged book any more, as after another program let go of its file: the
         library says what it is now. */
      if ((e as { status?: number }).status === 404) await rereadLibrary();
      setLoadError((e as Error).message);
    }
  }, [bookId, idFromFolder, folder, rereadLibrary]);

  useEffect(() => {
    void load();
  }, [load]);

  const restore = async (file: string) => {
    setRestoring(true);
    setRestoreError(null);
    let restoredId = bookId;
    let failure: string | null = null;
    try {
      restoredId = (await api.restoreBookBackup(bookId, file, idFromFolder, folder)).bookId ?? bookId;
    } catch (e) {
      failure = (e as Error).message;
      setRestoreError(failure);
    }
    /* Good or failed: a restore that landed but lost its answer has an unknown outcome. */
    dispatch(bookMetaActions.markNeedsFullRead({ bookId: restoredId, libraryReread: true }));
    const library = await rereadLibrary();
    setRestoring(false);
    if (failure === null) return;
    /* The snapshot can have gone in before the rest failed: then this row is gone, and the
       reason with it. */
    const rows = library?.authors.flatMap((a) => a.series.flatMap((s) => s.books));
    if (rows && !rows.some((b) => libraryRowKey(b) === libraryRowKey(book))) {
      dispatch(notificationsActions.pushToast({ kind: 'error', message: `“${book.title}”: ${failure}` }));
      return;
    }
    /* What made it fail can have changed the list too. */
    void load();
  };

  return (
    /* The card and the row around this are clickable. */
    <div className="flex flex-col items-start gap-2 max-w-md" onClick={(e) => e.stopPropagation()}>
      <p className="text-xs text-red-700 leading-relaxed">{DAMAGED_BOOK_NOTE}</p>
      {restoreError && (
        <p role="alert" className="text-xs text-red-700 font-semibold leading-relaxed">
          {restoreError}
        </p>
      )}
      {loadError ? (
        <>
          <p className="text-xs text-ink/70 leading-relaxed">{loadError}</p>
          <button
            type="button"
            onClick={() => void load()}
            className={`${BUTTON} w-full sm:w-auto border border-ink/20 text-ink hover:bg-ink/4`}
          >
            Try again
          </button>
        </>
      ) : snapshots === null ? (
        <p role="status" className="text-xs text-ink/60">
          Looking for snapshots…
        </p>
      ) : snapshots.length === 0 ? (
        <p className="text-xs text-ink/70 leading-relaxed">{NO_SNAPSHOT_NOTE}</p>
      ) : (
        <>
          <button
            type="button"
            disabled={restoring}
            onClick={() => setListOpen(true)}
            className={`${BUTTON} w-full sm:w-auto bg-ink text-canvas`}
          >
            {restoring ? 'Restoring…' : 'Restore a snapshot'}
          </button>
          <p className="text-[11px] text-ink/60">
            Restore it before you import the same book again.
          </p>
        </>
      )}

      <ConfirmDialog
        open={listOpen}
        eyebrow="Restore a snapshot"
        title={book.title}
        icon={<IconRefresh className="w-4 h-4" />}
        primaryLabel="Close"
        takesKeyboard
        body={
          <ul className="max-h-[50vh] overflow-y-auto divide-y divide-ink/10">
            {snapshots?.map((s) => (
              <li key={s.file} className="flex items-center justify-between gap-3 py-2">
                <span>
                  {dateOf(s)}
                  {s.otherImport && (
                    <span className="block text-xs font-semibold text-ink">{OTHER_IMPORT_MARK}</span>
                  )}
                </span>
                <button
                  type="button"
                  aria-label={restoreSnapshotLabel(s.createdAt)}
                  onClick={() => {
                    setListOpen(false);
                    setAsking(s);
                  }}
                  className={`${BUTTON} shrink-0 border border-ink/20 text-ink hover:bg-ink/4`}
                >
                  Restore
                </button>
              </li>
            ))}
          </ul>
        }
        onClose={() => setListOpen(false)}
      />
      <ConfirmDialog
        open={asking !== null}
        eyebrow="Restore"
        title={book.title}
        icon={<IconRefresh className="w-4 h-4" />}
        body={
          !asking
            ? ''
            : asking.otherImport
              ? `${OTHER_IMPORT_WARNING} ${DAMAGED_RESTORE_ANALYSIS_NOTE} Restore it?`
              : `Restore the snapshot from ${dateOf(asking)}? The book's details and chapters go back to that day. Your audio files stay. ${DAMAGED_RESTORE_ANALYSIS_NOTE}`
        }
        confirmLabel="Restore"
        takesKeyboard
        onConfirm={() => {
          const file = asking!.file;
          setAsking(null);
          void restore(file);
        }}
        onClose={() => setAsking(null)}
      />
    </div>
  );
}
