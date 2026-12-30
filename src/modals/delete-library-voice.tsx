/* #6857 — Delete on a My voices card. The window asks once; for a voice in use it then lists
   every character who would lose it before anything is deleted. It only shows what
   `deleteLibraryVoiceFlow` returns; the server decides and writes.

   Shell: the Assign dialog's (full screen on phones). */

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useAppDispatch, useAppSelector } from '../store';
import {
  deleteLibraryVoiceFlow,
  type DeleteLibraryVoiceOutcome,
} from '../store/delete-library-voice-flow';
import type { VoiceLibraryEntry } from '../store/voice-library-slice';
import type { VoiceLibraryUsageEntry } from '../lib/api';
import { IconClose, IconSpinner } from '../lib/icons';

interface Props {
  entry: VoiceLibraryEntry;
  onClose: () => void;
}

const PLAIN_BUTTON =
  'px-4 py-2 rounded-full border border-ink/10 bg-white text-sm font-medium text-ink/70 hover:text-ink disabled:opacity-50 min-h-[44px] fine-pointer:min-h-0';

/* A question takes a yes only when nothing was pressed for this long since it appeared, so the
   second press of a double press never answers a list that came up under it. Longer than the
   slowest double-click setting (900 ms on Windows). */
const SEEN_MS = 1000;

interface Line {
  name: string;
  notes: Set<string>;
}

/* Grouped by book in the order of the answer; a character listed twice in a book is shown
   once, with every note, so that there are as many lines as characters. Two folders can hold
   one book id (a copied book), so the names count too: every title and name in the answer is
   shown. */
function byBook(usage: VoiceLibraryUsageEntry[]) {
  const books = new Map<string, { title: string; lines: Map<string, Line> }>();
  for (const u of usage) {
    const bookKey = JSON.stringify([u.bookId, u.bookTitle]);
    const book = books.get(bookKey) ?? { title: u.bookTitle, lines: new Map<string, Line>() };
    books.set(bookKey, book);
    const who = JSON.stringify([u.characterId, u.characterName]);
    const line = book.lines.get(who) ?? { name: u.characterName, notes: new Set<string>() };
    book.lines.set(who, line);
    if (u.viaCopy) line.notes.add(`uses the copy "${u.viaCopy.name}"`);
    if (u.viaLink) line.notes.add("follows another character's voice");
  }
  return [...books].map(([key, b]) => ({
    key,
    title: b.title,
    lines: [...b.lines].map(([who, l]) => ({
      key: who,
      text: [l.name, [...l.notes].join(', ')].filter(Boolean).join(' — '),
    })),
  }));
}

export function DeleteLibraryVoiceDialog({ entry, onClose }: Props) {
  const dispatch = useAppDispatch();
  const entries = useAppSelector((s) => s.voiceLibrary.entries);

  const [usage, setUsage] = useState<VoiceLibraryUsageEntry[] | null>(null);
  /* The yes to the shown list. Unset, the next press checks again. */
  const [digest, setDigest] = useState<string | undefined>(undefined);
  const [listChanged, setListChanged] = useState(false);
  const [incomplete, setIncomplete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mayHaveLost, setMayHaveLost] = useState(false);
  const [waiting, setWaiting] = useState(true);
  const [earlyPresses, setEarlyPresses] = useState(0);
  const panelRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  /* `busy` is only seen after a redraw; two presses can land before it. */
  const running = useRef(false);

  /* Focus back to the card's button, or to the section when the card is gone. */
  useEffect(() => {
    const id = `voice-library-delete-${entry.voiceUuid}`;
    return () => {
      (
        document.querySelector<HTMLElement>(`[data-testid="${id}"]`) ??
        document.querySelector<HTMLElement>('[data-testid="my-voices-section"]')
      )?.focus();
    };
  }, [entry.voiceUuid]);

  /* On open, and on each answer, shown from its top. Until then the focus stays on the pressed
     button: a screen reader only announces a focus that moves. */
  useEffect(() => {
    if (busy) return;
    panelRef.current?.focus();
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [busy]);

  /* `remove` sets `waiting`, so no answer is ever on screen without it. */
  useEffect(() => {
    if (busy) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    /* A page in a hidden tab shows nobody a list: the second starts when it is visible. */
    const count = () => {
      clearTimeout(timer);
      if (document.visibilityState === 'visible') {
        timer = setTimeout(() => setWaiting(false), SEEN_MS);
      }
    };
    count();
    document.addEventListener('visibilitychange', count);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', count);
    };
  }, [busy, earlyPresses]);

  /* Nothing closes the window while a request runs: its answer is shown. */
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape' && !running.current) onClose();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  async function remove() {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setWaiting(true);
    setError(null);
    let outcome: DeleteLibraryVoiceOutcome;
    try {
      outcome = await dispatch(
        deleteLibraryVoiceFlow({ voiceUuid: entry.voiceUuid, usageDigest: digest }),
      );
    } catch (err) {
      console.error('[voices] delete failed', err);
      outcome = {
        kind: 'failed',
        message: 'The voice could not be deleted. Try again.',
        sent: true,
      };
    }
    running.current = false;
    setBusy(false);

    if (outcome.kind === 'failed') {
      setError(outcome.message);
      /* A yes may have cleared a book before it failed: start again from the check. */
      if (digest && outcome.sent) setMayHaveLost(true);
      setDigest(undefined);
    } else if (outcome.kind === 'confirm') {
      setUsage(outcome.usage);
      setDigest(outcome.usageDigest);
      setListChanged(!!outcome.listChanged);
      setMayHaveLost(false);
      setIncomplete(false);
    } else if (outcome.incomplete) {
      setIncomplete(true);
      setUsage(null);
      setDigest(undefined);
    } else {
      onClose();
    }
  }

  const copies = entries.filter((e) => e.clonedFrom === entry.voiceUuid).map((e) => e.name);
  /* A saved copy has no recording of its own, and Revoke has already erased one. */
  const hasRecording =
    entry.provenance === 'cloned' && !entry.clonedFrom && !entry.consent?.revokedAt;

  let body: ReactNode;
  if (incomplete) {
    body = (
      <p role="status">
        The voice is no longer used, but some of its files could not be erased. Try again to erase
        them.
      </p>
    );
  } else if (usage) {
    const books = byBook(usage);
    const count = books.reduce((n, b) => n + b.lines.length, 0);
    const one = count === 1;
    body = (
      <>
        {listChanged && (
          <p role="alert" className="font-medium">
            The list has changed since you opened this window. Check it once more.
          </p>
        )}
        <p className="font-semibold text-ink">
          {one ? 'This character' : `These ${count} characters`} will lose this voice:
        </p>
        {books.map((b) => (
          <div key={b.key}>
            <h4 className="font-semibold text-ink break-words">{b.title}</h4>
            <ul className="list-disc pl-5">
              {b.lines.map((l) => (
                <li key={l.key} className="break-words">
                  {l.text}
                </li>
              ))}
            </ul>
          </div>
        ))}
        <p>
          {one ? 'This character needs' : 'They need'} another voice before you generate more
          chapters. Chapters you&apos;ve already made keep their sound until you make them again.
        </p>
        <p className="font-medium">This can&apos;t be undone.</p>
      </>
    );
  } else {
    body = (
      <>
        <p>
          Castwright first checks which characters use this voice. If any do, you&apos;ll see them
          before anything is deleted.
        </p>
        {hasRecording && (
          <p>
            The recording and the voice built from it are deleted too.
            {copies.length > 0 && ` So are its copies: ${copies.join(', ')}.`}
          </p>
        )}
        {!hasRecording && copies.length > 0 && (
          <p>Its copies are deleted too: {copies.join(', ')}.</p>
        )}
        <p className="font-medium">This can&apos;t be undone.</p>
      </>
    );
  }

  return (
    <>
      <div
        data-testid="delete-voice-backdrop"
        onClick={busy ? undefined : onClose}
        className="fixed inset-0 bg-ink/40 z-50 fade-in"
      />
      <div
        className="fixed inset-0 z-50 grid sm:place-items-center sm:p-6 pointer-events-none"
        role="dialog"
        aria-modal="true"
        aria-label={`Delete ${entry.name}`}
      >
        <div
          ref={panelRef}
          tabIndex={-1}
          data-testid="delete-voice-dialog"
          className="bg-white sm:rounded-3xl shadow-float w-full h-full min-h-0 sm:h-auto sm:max-w-lg sm:max-h-[90vh] pointer-events-auto fade-in flex flex-col focus:outline-hidden"
        >
          <div className="px-6 py-4 border-b border-ink/10 flex items-center gap-3">
            <div className="flex-1 min-w-0">
              <p className="text-[10px] uppercase tracking-widest text-ink/60 font-semibold">
                My voices
              </p>
              <h3 className="text-base font-bold text-ink break-words">Delete {entry.name}?</h3>
            </div>
            <button
              type="button"
              onClick={onClose}
              disabled={busy}
              aria-label="Close"
              className="p-2 rounded-full hover:bg-ink/5 disabled:opacity-50 text-ink/60 min-h-[44px] min-w-[44px] fine-pointer:min-h-0 fine-pointer:min-w-0 grid place-items-center"
            >
              <IconClose className="w-4 h-4" />
            </button>
          </div>

          <div
            ref={bodyRef}
            aria-live="polite"
            className="px-6 py-5 space-y-3 overflow-y-auto flex-1 min-h-0 text-sm text-ink/80"
          >
            {error && (
              <div role="alert" className="text-red-600 font-medium">
                <p>{error}</p>
                {mayHaveLost && <p>Some of these characters may already have lost the voice.</p>}
              </div>
            )}
            {body}
          </div>

          <div className="px-6 py-4 border-t border-ink/10 flex flex-wrap items-center justify-end gap-3">
            <button
              type="button"
              data-testid="delete-voice-cancel"
              onClick={onClose}
              disabled={busy}
              className={PLAIN_BUTTON}
            >
              {incomplete ? 'Close' : usage ? 'Keep voice' : 'Cancel'}
            </button>
            <button
              type="button"
              data-testid="delete-voice-confirm"
              aria-disabled={waiting || undefined}
              onClick={() => (waiting ? setEarlyPresses((n) => n + 1) : void remove())}
              className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-full bg-red-600 text-white text-sm font-semibold min-h-[44px] fine-pointer:min-h-0 ${
                waiting
                  ? 'aria-disabled:opacity-50 aria-disabled:cursor-not-allowed'
                  : 'hover:bg-red-700'
              }`}
            >
              {busy && <IconSpinner className="w-4 h-4" />}
              {busy ? 'Deleting…' : 'Delete voice'}
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
