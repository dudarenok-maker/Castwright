/* Plan 312 / 317 — "All books in the series" or "Only this book", with what the first would change
   and what it would leave. Used by the assign dialog of My voices and by the question for a pick. */

import type { ReactNode } from 'react';
import type { components } from '../lib/api-types';
import { listOf } from '../lib/list-of';

export type SeriesBook = components['schemas']['SeriesBookEntry'];
export type Series = 'all' | 'book';

const LEFT_ALONE: Partial<Record<SeriesBook['state'], string>> = {
  kept_different: 'kept different on purpose',
  not_confirmed: 'cast not confirmed yet',
  other_language: 'in another language',
};

interface Props {
  /** The character's name. */
  name: string;
  seriesBooks: SeriesBook[];
  /** False once an earlier answer of the same question has settled the choice. */
  asking: boolean;
  choice: Series | null;
  /** The choice, or the one an earlier answer made. */
  effective: Series | null;
  onChoice: (series: Series) => void;
  /** The line under "All books in the series". */
  allNote: ReactNode;
  /** The engine a book "switches to". */
  switchTo: string;
  cloned?: boolean;
  cloneNames?: Record<string, string>;
}

export function SeriesChoice({
  name,
  seriesBooks,
  asking,
  choice,
  effective,
  onChoice,
  allNote,
  switchTo,
  cloned = false,
  cloneNames = {},
}: Props) {
  /* A later book that borrows a designed voice follows it, so "only this book"
     does not make the character differ from it. */
  const differing = seriesBooks
    .filter((b) => (b.state === 'differs' && !b.borrows) || (cloned && b.borrows))
    .map((b) => b.title);
  const changes = seriesBooks.filter(
    (b) => b.state === 'differs' && (b.replaces || b.switchEngine),
  );
  /* A book that borrows the voice follows it, so it is not left as it is. */
  const leftAlone = seriesBooks.filter((b) => LEFT_ALONE[b.state] && !b.borrows);

  const replacedIn = (b: SeriesBook) => {
    if (b.replaces === 'clone') return `replaces ${cloneNames[b.bookId] ?? 'a cloned voice'}`;
    if (b.replaces === 'designed') return 'replaces a designed voice';
    return b.replaces ? 'replaces another of your voices' : null;
  };

  return (
    <>
      {asking && (
        <fieldset className="space-y-2">
          <legend className="mb-2">
            {name} is also in{' '}
            {listOf(
              seriesBooks.filter((b) => b.state === 'differs' || b.borrows).map((b) => b.title),
            )}
            , with a different or borrowed voice. Where should this voice apply?
          </legend>
          <Choice value="all" checked={choice === 'all'} onChoice={onChoice}>
            <span className="block font-semibold text-ink">All books in the series</span>
            <span className="block text-[12px]">{allNote}</span>
          </Choice>
          <Choice value="book" checked={choice === 'book'} onChoice={onChoice}>
            <span className="block font-semibold text-ink">Only this book</span>
            <span className="block text-[12px]">
              {differing.length > 0
                ? `${name} will sound different here than in ${listOf(differing)}.`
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
                {[replacedIn(b), b.switchEngine ? `switches to ${switchTo}` : null]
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
    </>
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
