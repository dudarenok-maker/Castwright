/* Generic styled confirm/info dialog. Replaces window.confirm / window.alert
   so destructive and informational prompts share the same visual language as
   the rest of the app. Two modes:
     - confirm: a primary action button + Cancel. `variant: 'danger'` themes
       the primary button red; default themes it ink. onConfirm fires when
       the primary is clicked; onClose fires from Cancel or backdrop.
     - info: a single OK button. onConfirm/onClose collapse into the same
       handler so the caller doesn't have to wire both.

   Keyboard (#7018): on open the focus goes to Cancel, or to the only button in
   info mode. Escape does what Cancel does, Tab stays inside, and on close the
   focus goes back to where it was unless the caller has moved it.

   Render the dialog when `open` is true. Conditional mount instead of CSS
   visibility so the backdrop event handler doesn't intercept clicks when
   closed. */

import {
  useEffect,
  useId,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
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
}

/* The open dialogs, oldest first: only the last one answers Escape and Tab. */
const openPanels: HTMLElement[] = [];

const TABBABLE =
  'button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

/* A global Space shortcut must not take the press from a button in here, and a
   key held down since before the dialog opened must not press one. */
function keepKeys(e: ReactKeyboardEvent) {
  const space = normalizeKeyEvent(e.nativeEvent) === 'Space';
  if (space) e.stopPropagation();
  if (e.repeat && (space || e.key === 'Enter')) e.preventDefault();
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
}: ConfirmDialogProps) {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const footerRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const panel = panelRef.current!;
    const opener = document.activeElement as HTMLElement | null;
    const first = footerRef.current!.querySelector<HTMLElement>('button:not(:disabled)');
    (first ?? panel).focus();
    openPanels.push(panel);
    /* Capture phase: what listens for Escape underneath must not close too. */
    const onKey = (e: KeyboardEvent) => {
      /* `inert` = the page lock (lib/page-lock.ts), which swallows every key. */
      if (openPanels[openPanels.length - 1] !== panel || panel.closest('[inert]')) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeRef.current();
      } else if (e.key === 'Tab') {
        const inside = [...panel.querySelectorAll<HTMLElement>(TABBABLE)];
        const at = inside.indexOf(document.activeElement as HTMLElement);
        const leaving = e.shiftKey ? at <= 0 : at === -1 || at === inside.length - 1;
        if (!leaving) return;
        e.preventDefault();
        inside[e.shiftKey ? inside.length - 1 : 0]?.focus();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      openPanels.splice(openPanels.indexOf(panel), 1);
      const now = document.activeElement;
      if (opener?.isConnected && (!now || now === document.body || panel.contains(now))) {
        opener.focus();
      }
    };
  }, [open]);

  if (!open) return null;
  const isInfo = !confirmLabel;
  const isDanger = variant === 'danger';
  return (
    /* `contents`: no box of its own in the caller's layout. The second click of a double
       click whose first one opened the dialog presses nothing in it. */
    <div
      className="contents"
      onClickCapture={(e) => {
        if (e.detail > 1) e.stopPropagation();
      }}
      onKeyDown={keepKeys}
    >
      <div onClick={onClose} className="fixed inset-0 bg-ink/40 z-50 fade-in" />
      <div className="fixed inset-0 z-50 grid place-items-center p-6 pointer-events-none">
        <div
          ref={panelRef}
          tabIndex={-1}
          className="bg-white rounded-3xl shadow-float w-full max-w-lg pointer-events-auto fade-in overflow-hidden focus:outline-hidden"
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
    </div>
  );
}
