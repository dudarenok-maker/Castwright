/* #4948 (plan 312) — Assign on a My voices card: pick a book, then a character,
   then answer one question if the server has one. The dialog only shows what
   `assignLibraryVoiceFlow` returns; the server decides and writes.

   Shell: the Create-voice dialog's (full screen on phones). */

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useAppDispatch, useAppSelector } from '../store';
import { assignLibraryVoiceFlow } from '../store/assign-library-voice-flow';
import { libraryActions } from '../store/library-slice';
import { selectMyVoices, type VoiceLibraryEntry } from '../store/voice-library-slice';
import { api, type AssignLibraryVoiceConfirm, type AssignLibraryVoiceRefusal } from '../lib/api';
import { engineForModelKey } from '../lib/tts-models';
import type { Character, LibraryBook, LibraryBookStatus, TtsEngine } from '../lib/types';
import { IconClose, IconSpinner } from '../lib/icons';
import { borrowsVoiceLink } from '../lib/voice-status';

interface Props {
  entry: VoiceLibraryEntry;
  onClose: () => void;
}

type SeriesBook = NonNullable<AssignLibraryVoiceRefusal['seriesBooks']>[number];
type Need = NonNullable<AssignLibraryVoiceRefusal['needs']>[number];
type Series = NonNullable<AssignLibraryVoiceConfirm['series']>;

type Cast = { status: 'loading' } | { status: 'failed' } | { status: 'ready'; rows: Character[] };

interface Question {
  needs: Need[];
  seriesBooks: SeriesBook[];
  /** What earlier questions already answered. */
  answered: AssignLibraryVoiceConfirm;
  /** Names what was asked: every answer sends it back. */
  seriesDigest?: string;
  /** The picked row as the server read it for this question. */
  picked?: AssignLibraryVoiceRefusal['picked'];
  /** Set when the last answer was for a list that is out of date. */
  notice?: string;
}

const BLOCKED_BOOK: Partial<Record<LibraryBookStatus, string>> = {
  not_analysed: 'Not set up',
  analysing: 'Being analysed',
  cast_pending: 'Cast not confirmed yet',
  unreadable: "Can't be read",
  orphaned: 'Its files are missing',
};

const LEFT_ALONE: Partial<Record<SeriesBook['state'], string>> = {
  kept_different: 'kept different on purpose',
  not_confirmed: 'cast not confirmed yet',
  other_language: 'in another language',
};

const ROW_CLASS =
  'w-full min-h-[44px] flex items-center justify-between gap-3 px-3 py-2 rounded-xl border border-ink/10 text-left text-sm transition-colors';
const PICKABLE = 'text-ink hover:bg-ink/6';
const BLOCKED = 'text-ink/50 cursor-not-allowed';
const CHAPTERS_NOTE =
  'Chapters already generated keep the old voice until you generate them again.';
const PLAIN_BUTTON =
  'px-4 py-2 rounded-full border border-ink/10 bg-white text-sm font-medium text-ink/70 hover:text-ink min-h-[44px] fine-pointer:min-h-0';

function listOf(words: string[]): string {
  if (words.length < 2) return words.join('');
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

/** The voice a row holds that is not this one, in a listener's words. */
function heldVoice(
  row: Pick<Character, 'overrideTtsVoices'>,
  uuid: string,
  voices: VoiceLibraryEntry[],
): string | null {
  const { qwen, coqui } = row.overrideTtsVoices ?? {};
  /* Only a My voice in the Coqui slot counts as one the route would replace. */
  const slots = [qwen, coqui?.libraryUuid ? coqui : undefined];
  const held = slots.find((s) => s && s.libraryUuid !== uuid);
  if (!held) return null;
  if (!held.libraryUuid) return 'a designed voice';
  const kind = held.provenance === 'cloned' ? 'the cloned voice' : 'the voice';
  const name = voices.find((v) => v.voiceUuid === held.libraryUuid)?.name;
  return name
    ? `${kind} “${name}”`
    : `another ${held.provenance === 'cloned' ? 'cloned ' : ''}voice`;
}

/* What names the Qwen file a row renders: rows with the same one share a voice. */
const renderKey = (c: Character): string =>
  c.overrideTtsVoices?.qwen?.libraryUuid ?? c.voiceUuid ?? c.voiceId ?? c.id;

export function AssignLibraryVoiceDialog({ entry, onClose }: Props) {
  const dispatch = useAppDispatch();
  const books = useAppSelector((s) => s.library.books);
  const voices = useAppSelector(selectMyVoices);
  const modelKey = useAppSelector((s) => s.ui.ttsModelKey);

  const [library, setLibrary] = useState<'loading' | 'failed' | 'ready'>('loading');
  const [libraryAttempt, setLibraryAttempt] = useState(0);
  const [book, setBook] = useState<LibraryBook | null>(null);
  const [cast, setCast] = useState<Cast>({ status: 'loading' });
  const [row, setRow] = useState<Character | null>(null);
  const [question, setQuestion] = useState<Question | null>(null);
  const [choice, setChoice] = useState<Series | null>(null);
  const [cloneNames, setCloneNames] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ warning?: string } | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  /* Moves on when the dialog closes or leaves a book: an answer that started
     before the move is dropped. */
  const generation = useRef(0);

  useEffect(() => () => void (generation.current += 1), []);

  useEffect(() => {
    let cancelled = false;
    setLibrary('loading');
    api
      .getLibrary()
      .then((res) => {
        if (cancelled) return;
        dispatch(libraryActions.hydrate(res));
        setLibrary('ready');
      })
      .catch((err) => {
        if (cancelled) return;
        console.error('[voices] could not read the library for assign', err);
        setLibrary('failed');
      });
    return () => {
      cancelled = true;
    };
  }, [dispatch, libraryAttempt]);

  /* Focus back to the card the dialog was opened from. */
  useEffect(() => {
    const id = `voice-library-assign-${entry.voiceUuid}`;
    return () => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)?.focus();
  }, [entry.voiceUuid]);

  /* On open, and whenever the step changes (the focused button is gone by then). */
  useEffect(() => {
    panelRef.current?.focus();
  }, [book, question, done]);

  /* Nothing closes or leaves the step while a write may be running: its answer is shown. */
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape' && !busy) onClose();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, busy]);

  /* The server's list says only that a clone would be replaced; its name is read
     from that book's cast. Without it the line still says "a cloned voice". */
  useEffect(() => {
    const cloned = question?.seriesBooks.filter((b) => b.replaces === 'clone') ?? [];
    if (!row || cloned.length === 0) return;
    let cancelled = false;
    for (const other of cloned) {
      api
        .getBookState(other.bookId)
        .then((read) => {
          const match = read?.cast?.characters.find(
            (c) =>
              (c.id === row.id || c.name === row.name) &&
              heldVoice(c, entry.voiceUuid, voices)?.startsWith('the cloned voice'),
          );
          const name = match && heldVoice(match, entry.voiceUuid, voices);
          if (!cancelled && name) setCloneNames((all) => ({ ...all, [other.bookId]: name }));
        })
        .catch((err) => console.error('[voices] could not read a cast for assign', err));
    }
    return () => {
      cancelled = true;
    };
  }, [question, row, entry.voiceUuid, voices]);

  function leaveStep() {
    generation.current += 1;
    setRow(null);
    setQuestion(null);
    setChoice(null);
    setCloneNames({});
    setBusy(false);
    setError(null);
  }

  function back() {
    const fromQuestion = !!question;
    leaveStep();
    if (!fromQuestion) setBook(null);
  }

  async function pickBook(picked: LibraryBook) {
    leaveStep();
    const mine = generation.current;
    setBook(picked);
    setCast({ status: 'loading' });
    let rows: Character[] | undefined;
    try {
      rows = (await api.getBookState(picked.bookId))?.cast?.characters;
    } catch (err) {
      console.error('[voices] could not read the cast for assign', err);
    }
    if (mine !== generation.current) return;
    setCast(rows ? { status: 'ready', rows } : { status: 'failed' });
  }

  async function assign(target: Character, confirm: AssignLibraryVoiceConfirm) {
    if (!book || busy) return;
    setRow(target);
    setBusy(true);
    setError(null);
    let outcome;
    try {
      outcome = await dispatch(
        assignLibraryVoiceFlow({
          entry,
          bookId: book.bookId,
          characterId: target.id,
          confirm,
        }),
      );
    } catch (err) {
      console.error('[voices] assign failed', err);
      outcome = { kind: 'failed' as const, message: "The voice couldn't be assigned. Try again." };
    }
    setBusy(false);
    if (outcome.kind === 'failed') return setError(outcome.message);
    if (outcome.kind === 'done') return setDone({ warning: outcome.warning });
    setChoice(null);
    const needs = outcome.needs ?? [];
    /* A list that changed is answered again from the start. */
    const again: AssignLibraryVoiceConfirm =
      needs.includes('series') || confirm.series !== 'all' ? {} : { series: 'all' };
    setQuestion({
      needs,
      seriesBooks: outcome.seriesBooks ?? [],
      answered: outcome.listChanged ? again : confirm,
      seriesDigest: outcome.seriesDigest,
      picked: outcome.picked,
      notice: outcome.listChanged ? outcome.message : undefined,
    });
  }

  const effective = choice ?? question?.answered.series ?? null;
  const waitingForChoice = !!question?.needs.includes('series') && !choice;
  const rewritten =
    effective === 'all' ? (question?.seriesBooks.filter((b) => b.state === 'differs') ?? []) : [];

  function confirmQuestion() {
    if (!question || !row || waitingForChoice) return;
    const next: AssignLibraryVoiceConfirm = { ...question.answered };
    if (question.needs.includes('series') && choice) next.series = choice;
    /* "All" also covers what its list shows for the other books. */
    if (question.needs.includes('replace') || rewritten.some((b) => b.replaces))
      next.replace = true;
    if (question.needs.includes('switch_engine') || rewritten.some((b) => b.switchEngine)) {
      next.switchEngine = true;
    }
    if (question.seriesDigest) next.seriesDigest = question.seriesDigest;
    void assign(row, next);
  }

  const engineOf = (c: Character): TtsEngine => c.ttsEngine ?? engineForModelKey(modelKey);

  let body: ReactNode;
  if (done) {
    body = (
      <div data-testid="assign-done" role="status" className="space-y-2 text-sm text-ink/80">
        <p>
          {entry.name} is now the voice of {row?.name}.
        </p>
        {done.warning && <p className="font-medium">{done.warning}</p>}
        <p className="text-[12px] text-ink/60">{CHAPTERS_NOTE}</p>
      </div>
    );
  } else if (question && row && book) {
    body = (
      <QuestionBody
        entry={entry}
        row={row}
        book={book}
        question={question}
        choice={choice}
        onChoice={setChoice}
        effective={effective}
        held={heldVoice(question.picked ?? row, entry.voiceUuid, voices)}
        cloneNames={cloneNames}
        sharing={
          cast.status === 'ready'
            ? cast.rows
                .filter(
                  (c) =>
                    c.id !== row.id &&
                    renderKey(c) === renderKey(row) &&
                    !borrowsVoiceLink(c, cast.rows),
                )
                .map((c) => c.name)
            : []
        }
      />
    );
  } else if (book) {
    body = (
      <div className="space-y-2">
        <p className="text-sm text-ink/70">
          Which character in <strong className="text-ink">{book.title}</strong>?
        </p>
        {cast.status === 'loading' && (
          <Loading testId="assign-cast-loading">Loading the cast…</Loading>
        )}
        {cast.status === 'failed' && (
          <div data-testid="assign-cast-failed" role="alert" className="space-y-2">
            <p className="text-sm text-ink/80">That book&rsquo;s cast couldn&rsquo;t be read.</p>
            <button type="button" className={PLAIN_BUTTON} onClick={() => void pickBook(book)}>
              Try again
            </button>
          </div>
        )}
        {cast.status === 'ready' && cast.rows.length === 0 && (
          <p className="text-sm text-ink/60">This book has no characters.</p>
        )}
        {cast.status === 'ready' &&
          cast.rows.map((c) => {
            const uses = c.overrideTtsVoices?.[engineOf(c)]?.libraryUuid === entry.voiceUuid;
            const blocked = uses || busy;
            return (
              <button
                key={c.id}
                type="button"
                data-testid={`assign-character-${c.id}`}
                aria-disabled={blocked || undefined}
                onClick={blocked ? undefined : () => void assign(c, {})}
                className={`${ROW_CLASS} ${blocked ? BLOCKED : PICKABLE}`}
              >
                <span className="font-semibold truncate">{c.name}</span>
                {uses && <span className="text-[11px] shrink-0">Already uses this voice</span>}
                {busy && row?.id === c.id && (
                  <span className="inline-flex items-center gap-1.5 text-[11px] shrink-0">
                    <IconSpinner className="w-4 h-4" />
                    Assigning…
                  </span>
                )}
              </button>
            );
          })}
      </div>
    );
  } else {
    body = (
      <div className="space-y-2">
        {library === 'loading' && <Loading testId="assign-loading">Loading your books…</Loading>}
        {library === 'failed' && (
          <div data-testid="assign-library-failed" role="alert" className="space-y-2">
            <p className="text-sm text-ink/80">Your books couldn&rsquo;t be loaded.</p>
            <button
              type="button"
              className={PLAIN_BUTTON}
              onClick={() => setLibraryAttempt((n) => n + 1)}
            >
              Try again
            </button>
          </div>
        )}
        {library === 'ready' && books.length === 0 && (
          <p data-testid="assign-library-empty" className="text-sm text-ink/70">
            You have no books yet. Add a book first, then assign this voice to one of its
            characters.
          </p>
        )}
        {library === 'ready' && books.length > 0 && (
          <>
            <p className="text-sm text-ink/70">Which book?</p>
            {books.map((b) => {
              /* #7017 — no route finds a book whose id came from its folder. */
              const reason =
                BLOCKED_BOOK[b.status] ?? (b.idFromFolder ? BLOCKED_BOOK.unreadable : undefined);
              return (
                <button
                  key={b.bookId}
                  type="button"
                  data-testid={`assign-book-${b.bookId}`}
                  aria-disabled={reason ? true : undefined}
                  onClick={reason ? undefined : () => void pickBook(b)}
                  className={`${ROW_CLASS} ${reason ? BLOCKED : PICKABLE}`}
                >
                  <span className="min-w-0">
                    <span className="block font-semibold truncate">{b.title}</span>
                    <span className="block text-[11px] text-ink/60 truncate">{b.author}</span>
                  </span>
                  {reason && (
                    <span data-testid={`assign-book-reason-${b.bookId}`} className="text-[11px]">
                      {reason}
                    </span>
                  )}
                </button>
              );
            })}
          </>
        )}
      </div>
    );
  }

  return (
    <>
      <div onClick={busy ? undefined : onClose} className="fixed inset-0 bg-ink/40 z-50 fade-in" />
      <div
        className="fixed inset-0 z-50 grid sm:place-items-center sm:p-6 pointer-events-none"
        role="dialog"
        aria-modal="true"
        aria-label={`Assign ${entry.name}`}
      >
        <div
          ref={panelRef}
          tabIndex={-1}
          data-testid="assign-voice-dialog"
          className="bg-white sm:rounded-3xl shadow-float w-full h-full min-h-0 sm:h-auto sm:max-w-lg sm:max-h-[90vh] pointer-events-auto fade-in flex flex-col focus:outline-hidden"
        >
          <div className="px-6 py-4 border-b border-ink/10 flex items-center gap-3">
            <div className="flex-1 min-w-0">
              <p className="text-[10px] uppercase tracking-widest text-ink/60 font-semibold">
                My voices
              </p>
              <h3 className="text-base font-bold text-ink truncate">Assign {entry.name}</h3>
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

          <div className="px-6 py-5 space-y-4 overflow-y-auto flex-1">
            {body}
            {error && (
              <p
                data-testid="assign-error"
                role="alert"
                className="text-sm text-red-600 font-medium"
              >
                {error}
              </p>
            )}
          </div>

          <div className="px-6 py-4 border-t border-ink/10 flex items-center justify-end gap-3">
            {book && !done && (
              <button
                type="button"
                onClick={back}
                disabled={busy}
                className={`${PLAIN_BUTTON} disabled:opacity-50 mr-auto`}
              >
                Back
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              disabled={busy}
              className={`${PLAIN_BUTTON} disabled:opacity-50`}
            >
              {done ? 'Done' : 'Cancel'}
            </button>
            {question && !done && (
              <button
                type="button"
                data-testid="assign-confirm"
                aria-disabled={waitingForChoice || busy || undefined}
                onClick={confirmQuestion}
                className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-full bg-ink text-canvas text-sm font-semibold min-h-[44px] fine-pointer:min-h-0 ${
                  waitingForChoice || busy ? 'opacity-50 cursor-not-allowed' : 'hover:bg-ink-soft'
                }`}
              >
                {busy && <IconSpinner className="w-4 h-4" />}
                {busy ? 'Assigning…' : 'Assign voice'}
              </button>
            )}
          </div>
        </div>
      </div>
    </>
  );
}

function Loading({ testId, children }: { testId: string; children: ReactNode }) {
  return (
    <p data-testid={testId} role="status" className="flex items-center gap-2 text-sm text-ink/60">
      <IconSpinner className="w-4 h-4" />
      {children}
    </p>
  );
}

function QuestionBody({
  entry,
  row,
  book,
  question,
  choice,
  onChoice,
  effective,
  held,
  cloneNames,
  sharing,
}: {
  entry: VoiceLibraryEntry;
  row: Character;
  book: LibraryBook;
  question: Question;
  choice: Series | null;
  onChoice: (series: Series) => void;
  effective: Series | null;
  held: string | null;
  cloneNames: Record<string, string>;
  /** Other rows of the picked book on the picked row's voice, which no choice writes. */
  sharing: string[];
}) {
  const { needs, seriesBooks, picked } = question;
  const cloned = entry.provenance === 'cloned';
  /* A later book that borrows the voice keeps it under "only this book" (plan 317), so the
     character then differs from it too. */
  const differing = seriesBooks
    .filter((b) => b.state === 'differs' || b.borrows)
    .map((b) => b.title);
  const rewrittenByAll = (b: SeriesBook) => b.state === 'differs' || b.state === 'same';
  const borrowers = seriesBooks
    .filter((b) => b.borrows && !(effective === 'all' && rewrittenByAll(b)))
    .map((b) => b.title);
  const changes = seriesBooks.filter(
    (b) => b.state === 'differs' && (b.replaces || b.switchEngine),
  );
  /* A book that borrows the voice has its own sentence below, so it is not listed here. */
  const leftAlone = seriesBooks.filter((b) => LEFT_ALONE[b.state] && !b.borrows);

  const replacedIn = (b: SeriesBook) => {
    if (b.replaces === 'clone') return `replaces ${cloneNames[b.bookId] ?? 'a cloned voice'}`;
    if (b.replaces === 'designed') return 'replaces a designed voice';
    return b.replaces ? 'replaces another of your voices' : null;
  };

  return (
    <div data-testid="assign-question" className="space-y-3 text-sm text-ink/80">
      {question.notice && (
        <p data-testid="assign-list-changed" role="alert" className="font-medium">
          {question.notice}
        </p>
      )}
      <p className="font-semibold text-ink">
        Before {entry.name} is assigned to {row.name} in {book.title}:
      </p>
      {needs.includes('replace') && picked?.hasVoice !== false && (
        <p>
          {row.name} already has {held ?? 'a voice'}. It will be replaced.
        </p>
      )}
      {needs.includes('switch_engine') && picked?.switchEngine !== false && (
        <p>
          The voice engine {row.name} is on now can&rsquo;t play this voice. Castwright will switch{' '}
          {row.name} to Qwen.
        </p>
      )}
      {needs.includes('series') && (
        <fieldset className="space-y-2">
          <legend className="mb-2">
            {row.name} is also in{' '}
            {listOf(
              seriesBooks.filter((b) => b.state === 'differs' || b.borrows).map((b) => b.title),
            )}
            , with a different or borrowed voice. Where should this voice apply?
          </legend>
          <Choice value="all" checked={choice === 'all'} onChoice={onChoice}>
            <span className="block font-semibold text-ink">All books in the series</span>
            <span className="block text-[12px]">
              {sharing.length > 0
                ? `${row.name} gets this voice in every book. ${listOf(sharing)} ${
                    sharing.length > 1 ? 'share' : 'shares'
                  } a voice with ${row.name} in ${book.title} and ${
                    sharing.length > 1 ? 'keep' : 'keeps'
                  } it.`
                : `${row.name} keeps one voice everywhere.`}
            </span>
          </Choice>
          <Choice value="book" checked={choice === 'book'} onChoice={onChoice}>
            <span className="block font-semibold text-ink">Only this book</span>
            <span className="block text-[12px]">
              {differing.length > 0
                ? `${row.name} will sound different here than in ${listOf(differing)}.`
                : 'No other book’s cast is changed.'}
            </span>
          </Choice>
        </fieldset>
      )}
      {effective === 'all' && changes.length > 0 && (
        <div data-testid="assign-all-changes">
          <p className="font-semibold text-ink">Also changes</p>
          <ul className="list-disc pl-5">
            {changes.map((b) => (
              <li key={b.bookId}>
                {b.title}:{' '}
                {[replacedIn(b), b.switchEngine ? 'switches to Qwen' : null]
                  .filter(Boolean)
                  .join(', ')}
              </li>
            ))}
          </ul>
        </div>
      )}
      {effective === 'all' && leftAlone.length > 0 && (
        <div data-testid="assign-left-alone">
          <p className="font-semibold text-ink">Left as they are</p>
          <ul className="list-disc pl-5">
            {leftAlone.map((b) => (
              <li key={b.bookId}>
                {b.title}: {LEFT_ALONE[b.state]}
              </li>
            ))}
          </ul>
        </div>
      )}
      {borrowers.length > 0 && (
        <p data-testid="assign-borrowers">
          {listOf(borrowers)} {borrowers.length > 1 ? 'borrow' : 'borrows'} this character&rsquo;s
          voice.{' '}
          {cloned
            ? 'The characters there keep the voice they have. A cloned voice is never passed on.'
            : effective === 'book'
              ? `Characters linked to ${row.name} in other books keep the voice they have.`
              : effective === 'all'
                ? 'The characters there will follow the new voice.'
                : null}
        </p>
      )}
      <p className="text-[12px] text-ink/60">{CHAPTERS_NOTE}</p>
    </div>
  );
}

function Choice({
  value,
  checked,
  onChoice,
  children,
}: {
  value: Series;
  checked: boolean;
  onChoice: (series: Series) => void;
  children: ReactNode;
}) {
  return (
    <label
      className={`flex items-start gap-3 px-3 py-2 min-h-[44px] rounded-xl border cursor-pointer ${
        checked ? 'border-magenta bg-magenta/10' : 'border-ink/10 hover:bg-ink/6'
      }`}
    >
      <input
        type="radio"
        name="assign-series"
        value={value}
        data-testid={`assign-series-${value}`}
        checked={checked}
        onChange={() => onChoice(value)}
        className="mt-1 accent-magenta"
      />
      <span>{children}</span>
    </label>
  );
}
