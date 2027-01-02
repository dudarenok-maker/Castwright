/* Plan 317, "The question for a pick": a ready-made voice picked for a character who follows
   others would change linked books, so the server asks "whole series or only this book" first.
   Nothing is written until the answer. Full screen on phones. */

import { useEffect, useRef, useState } from 'react';
import type { PickQuestion } from '../lib/api';
import { IconClose, IconSpinner } from '../lib/icons';
import { SeriesChoice, type Series } from './series-choice';

interface Props {
  characterName: string;
  voiceName: string;
  /** The label of the picked voice's engine. */
  engineName: string;
  question: PickQuestion;
  busy: boolean;
  onAnswer: (series: Series) => void;
  onCancel: () => void;
  /** Where the focus goes back to when what had it is gone. */
  returnFocus?: () => HTMLElement | null;
}

export function PickQuestionDialog({
  characterName,
  voiceName,
  engineName,
  question,
  busy,
  onAnswer,
  onCancel,
  returnFocus,
}: Props) {
  const [choice, setChoice] = useState<Series | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const returnRef = useRef(returnFocus);
  returnRef.current = returnFocus;

  /* Declared first: it reads the focus before the panel takes it. */
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    return () => {
      const back =
        opener && opener !== document.body && opener.isConnected ? opener : returnRef.current?.();
      back?.focus();
    };
  }, []);

  /* On open, and again for a list that changed: that one is answered from the start. */
  useEffect(() => {
    setChoice(null);
    panelRef.current?.focus();
  }, [question]);

  /* Capture phase: what listens for Escape underneath must not close too. */
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (!busy) onCancel();
      } else if (e.key === 'Tab') {
        const inside = [
          ...panelRef.current!.querySelectorAll<HTMLElement>('button:not([disabled]), input'),
        ];
        const at = inside.indexOf(document.activeElement as HTMLElement);
        const leaving = e.shiftKey ? at <= 0 : at === -1 || at === inside.length - 1;
        if (!leaving) return;
        e.preventDefault();
        inside[e.shiftKey ? inside.length - 1 : 0]?.focus();
      }
    }
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [busy, onCancel]);

  const waiting = !choice || busy;

  return (
    <>
      <div
        onClick={busy ? undefined : onCancel}
        className="fixed inset-0 bg-ink/40 z-[60] fade-in"
      />
      <div
        className="fixed inset-0 z-[60] grid sm:place-items-center sm:p-6 pointer-events-none"
        role="dialog"
        aria-modal="true"
        aria-label={`Use ${voiceName} for ${characterName}`}
      >
        <div
          ref={panelRef}
          tabIndex={-1}
          data-testid="pick-question-dialog"
          className="bg-white sm:rounded-3xl shadow-float w-full h-full min-w-0 min-h-0 sm:h-auto sm:max-w-lg sm:max-h-[90vh] pointer-events-auto fade-in flex flex-col focus:outline-hidden"
        >
          <div className="px-6 py-4 border-b border-ink/10 flex items-center gap-3">
            <h3 className="flex-1 min-w-0 text-base font-bold text-ink truncate">
              Use {voiceName} for {characterName}
            </h3>
            <button
              type="button"
              onClick={onCancel}
              disabled={busy}
              aria-label="Close"
              className="p-2 rounded-full hover:bg-ink/5 disabled:opacity-50 text-ink/60 min-h-[44px] min-w-[44px] fine-pointer:min-h-0 fine-pointer:min-w-0 grid place-items-center"
            >
              <IconClose className="w-4 h-4" />
            </button>
          </div>

          <div className="px-6 py-5 space-y-3 overflow-y-auto flex-1 text-sm text-ink/80">
            {question.listChanged && (
              <p data-testid="assign-list-changed" role="alert" className="font-medium">
                {question.message}
              </p>
            )}
            <SeriesChoice
              name={characterName}
              seriesBooks={question.seriesBooks}
              asking
              choice={choice}
              effective={choice}
              onChoice={setChoice}
              allNote={`${characterName} gets this voice in the linked books.`}
              switchTo={engineName}
            />
            <p className="text-[12px] text-ink/60">
              Chapters already generated keep the old voice until you generate them again.
            </p>
          </div>

          <div className="px-6 py-4 border-t border-ink/10 flex items-center justify-end gap-3">
            <button
              type="button"
              onClick={onCancel}
              disabled={busy}
              className="px-4 py-2 rounded-full border border-ink/10 bg-white text-sm font-medium text-ink/70 hover:text-ink disabled:opacity-50 min-h-[44px] fine-pointer:min-h-0"
            >
              Cancel
            </button>
            <button
              type="button"
              data-testid="pick-question-confirm"
              aria-disabled={waiting || undefined}
              onClick={() => {
                if (choice && !busy) onAnswer(choice);
              }}
              className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-full bg-ink text-canvas text-sm font-semibold min-h-[44px] fine-pointer:min-h-0 ${
                waiting ? 'opacity-50 cursor-not-allowed' : 'hover:bg-ink-soft'
              }`}
            >
              {busy && <IconSpinner className="w-4 h-4" />}
              {busy ? 'Changing…' : 'Change voice'}
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
