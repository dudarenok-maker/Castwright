/* Generic styled confirm/info dialog. Replaces window.confirm / window.alert
   so destructive and informational prompts share the same visual language as
   the rest of the app. Two modes:
     - confirm: a primary action button + Cancel. `variant: 'danger'` themes
       the primary button red; default themes it ink. onConfirm fires when
       the primary is clicked; onClose fires from Cancel or backdrop.
     - info: a single OK button. onConfirm/onClose collapse into the same
       handler so the caller doesn't have to wire both.

   Render the dialog when `open` is true. Conditional mount instead of CSS
   visibility so the backdrop event handler doesn't intercept clicks when
   closed. */

import {
  useEffect,
  useId,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import { IconClose } from '../lib/icons';
import { normalizeKeyEvent } from '../lib/keybindings';
import { PrimaryButton } from '../components/primitives';

export type ConfirmDialogVariant = 'default' | 'danger';

interface ConfirmDialogProps {
  open: boolean;
  /** Small chip above the title — categorises the action (e.g. "Re-parse",
      "Delete"). Mirrors the regenerate modal's eyebrow. */
  eyebrow?: string;
  title: string;
  /** Either a string (rendered as a paragraph) or arbitrary node for richer
      content (lists, formatted ranges). */
  body: ReactNode;
  /** Lead icon shown on the header chip. */
  icon?: ReactNode;
  /** When set, renders Confirm + Cancel buttons. When omitted, renders a
      single button (info mode). The info-mode button defaults to "OK" and
      just closes; pass `primaryLabel` + `onPrimaryAction` to repurpose it
      as a forward-navigation CTA (e.g. "Analyse now" after a re-parse). */
  confirmLabel?: string;
  cancelLabel?: string;
  primaryLabel?: string;
  onPrimaryAction?: () => void;
  /** Disables the info-mode primary button (e.g. while the book it acts on restructures). */
  primaryDisabled?: boolean;
  variant?: ConfirmDialogVariant;
  onConfirm?: () => void;
  onClose: () => void;
  /** #7018 — for a dialog the user has just opened. The only controls in its body are
      buttons, or none. Focus goes to the first footer button (Cancel, or the single one),
      Escape does what it does, Tab stays inside, focus goes back on close, and the second click of a double click is ignored.
      Not for a dialog that opens by itself: a key typed elsewhere would press its button. */
  takesKeyboard?: boolean;
}

/* A global Space shortcut must not take the press from a button in here, and a
   key held down since before the dialog opened must not press one. */
function keepKeys(e: ReactKeyboardEvent) {
  const space = normalizeKeyEvent(e.nativeEvent) === 'Space';
  if (space) e.stopPropagation();
  if (e.repeat && (space || e.key === 'Enter')) e.preventDefault();
}

/* The second click of a double click whose first one opened the dialog. */
function ignoreSecondClick(e: ReactMouseEvent) {
  if (e.detail > 1) e.stopPropagation();
}

export function ConfirmDialog({
  open,
  eyebrow,
  title,
  body,
  icon,
  confirmLabel,
  cancelLabel = 'Cancel',
  primaryLabel,
  onPrimaryAction,
  primaryDisabled = false,
  variant = 'default',
  onConfirm,
  onClose,
  takesKeyboard = false,
}: ConfirmDialogProps) {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const footerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open || !takesKeyboard) return;
    const opener = document.activeElement as HTMLElement | null;
    footerRef.current!.querySelector('button')!.focus();
    return () => opener?.focus();
  }, [open, takesKeyboard]);

  useEffect(() => {
    if (!open || !takesKeyboard) return;
    /* Capture phase: what listens for Escape underneath must not close too. */
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      } else if (e.key === 'Tab') {
        const inside = [...panelRef.current!.querySelectorAll('button')];
        const at = inside.indexOf(document.activeElement as HTMLButtonElement);
        const leaving = e.shiftKey ? at <= 0 : at === -1 || at === inside.length - 1;
        if (!leaving) return;
        e.preventDefault();
        inside[e.shiftKey ? inside.length - 1 : 0].focus();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });

  if (!open) return null;
  const guard = takesKeyboard
    ? { onClickCapture: ignoreSecondClick, onKeyDown: keepKeys }
    : undefined;
  const isInfo = !confirmLabel;
  const isDanger = variant === 'danger';
  return (
    <>
      <div {...guard} onClick={onClose} className="fixed inset-0 bg-ink/40 z-50 fade-in" />
      <div
        {...guard}
        className="fixed inset-0 z-50 grid place-items-center p-6 pointer-events-none"
      >
        <div
          ref={panelRef}
          className="bg-white rounded-3xl shadow-float w-full max-w-lg pointer-events-auto fade-in overflow-hidden"
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
        >
          <div className="px-6 py-4 border-b border-ink/10 flex items-center gap-3">
            {icon && (
              <span
                className={`w-9 h-9 rounded-full grid place-items-center shrink-0 ${isDanger ? 'bg-red-50 text-red-700' : 'bg-peach/15 text-magenta'}`}
              >
                {icon}
              </span>
            )}
            <div className="flex-1 min-w-0">
              {eyebrow && (
                <p className="text-[10px] uppercase tracking-widest text-ink/60 font-semibold">
                  {eyebrow}
                </p>
              )}
              <h3 id={titleId} className="text-base font-bold text-ink truncate">
                {title}
              </h3>
            </div>
            <button
              onClick={onClose}
              className="p-2 rounded-full hover:bg-ink/5 text-ink/60"
              aria-label="Close"
            >
              <IconClose className="w-4 h-4" />
            </button>
          </div>

          <div className="px-6 py-5 text-sm text-ink/75 leading-relaxed">
            {typeof body === 'string' ? <p>{body}</p> : body}
          </div>

          <div
            ref={footerRef}
            className="px-6 py-4 border-t border-ink/10 flex items-center justify-end gap-3"
          >
            {!isInfo && (
              <button onClick={onClose} className="text-sm font-medium text-ink/60 hover:text-ink">
                {cancelLabel}
              </button>
            )}
            {isInfo ? (
              <PrimaryButton
                variant="dark"
                disabled={primaryDisabled}
                onClick={() => {
                  onPrimaryAction?.();
                  onClose();
                }}
              >
                {primaryLabel ?? 'OK'}
              </PrimaryButton>
            ) : isDanger ? (
              <button
                onClick={onConfirm}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-red-600 text-white text-sm font-semibold hover:bg-red-700"
              >
                {confirmLabel}
              </button>
            ) : (
              <PrimaryButton variant="dark" onClick={onConfirm ?? onClose}>
                {confirmLabel}
              </PrimaryButton>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
