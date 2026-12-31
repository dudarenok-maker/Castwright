/* fe-2 — keyboard-shortcut primitives.
 *
 * A small, framework-light layer the mini-player uses to bind play/pause to a
 * user-overridable key (settings-slice). Generalises the window-keydown pattern
 * the marker `M` shortcut already uses in mini-player.tsx: ignore events from
 * text-entry targets, ignore modifier chords, match a NORMALISED key token.
 *
 * Normalised token: 'Space' for the space bar (its event.key is a literal ' ',
 * which is unreadable in a settings UI), or a single uppercased character like
 * 'K'. Other keys aren't bindable in v1 and normalise to null. */

import { useEffect } from 'react';
import type { TextScale } from '../store/settings-slice';

/** Root-font-size percentage for each text-scale step. Tailwind's type scale is
    rem-based, so scaling `<html>`'s font-size scales the whole UI. */
export const TEXT_SCALE_PERCENT: Record<TextScale, number> = {
  normal: 100,
  large: 112,
  larger: 125,
};

/** True when the event originated in a text-entry control, where a global
    shortcut must NOT fire (typing 'k' in a field shouldn't toggle playback). */
export function isTextEntryTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || !el.tagName) return false;
  return (
    el.tagName === 'INPUT' ||
    el.tagName === 'TEXTAREA' ||
    el.tagName === 'SELECT' ||
    el.isContentEditable === true
  );
}

/** Reduce a keydown to a bindable token, or null if it isn't bindable.
    'Space' for the space bar; a single printable char uppercased (so 'k' and
    'K' bind identically). Modifier-only presses and multi-char keys → null. */
export function normalizeKeyEvent(e: KeyboardEvent): string | null {
  if (e.code === 'Space' || e.key === ' ' || e.key === 'Spacebar') return 'Space';
  if (e.key.length === 1) {
    const upper = e.key.toUpperCase();
    /* Only letters/digits/punctuation — a single visible char. */
    return upper.trim() === '' ? null : upper;
  }
  return null;
}

/* #7005 — Space belongs to a control that was reached with the keyboard: one is, when the last
   thing the user did before it got the focus was a key press, not a pointer press (so a focus
   moved by a script, as into a dialog, follows how the user got there; a later press on it with
   the pointer gives Space back to the shortcut). `:focus-visible` cannot tell: Chromium turns it
   on with the next key pressed. Tracked from load, before any shortcut is bound. */
let lastInputWasKey = true;
let focused: EventTarget | null = null;
let focusedByKeyboard = false;

if (typeof window !== 'undefined') {
  window.addEventListener(
    'keydown',
    () => {
      lastInputWasKey = true;
    },
    true,
  );
  window.addEventListener(
    'pointerdown',
    () => {
      lastInputWasKey = false;
      focusedByKeyboard = false;
    },
    true,
  );
  window.addEventListener(
    'focusin',
    (e) => {
      /* The same element again is the window coming back, not a new way of getting there. */
      if (e.target === focused) return;
      focused = e.target;
      focusedByKeyboard = lastInputWasKey;
    },
    true,
  );
}

/* What Space presses. Not a link: a browser does not press one with Space. */
const SPACE_CONTROLS = [
  'button',
  'summary',
  'input:is([type=checkbox], [type=radio], [type=button], [type=submit], [type=reset])',
  '[role=button], [role=switch], [role=checkbox], [role=radio], [role=option], [role=tab]',
  '[role=menuitem], [role=menuitemcheckbox], [role=menuitemradio]',
].join(', ');

function spaceControl(target: EventTarget | null): Element | null {
  if (!(target instanceof Element)) return null;
  return target.matches(SPACE_CONTROLS) && !target.matches('a[href], :disabled') ? target : null;
}

/** Human label for a normalised token, for the rebind UI. */
export function formatKeyLabel(key: string): string {
  if (key === 'Space') return 'Space';
  return key;
}

/**
 * Bind a single global keyboard shortcut to `handler`.
 *
 * Mirrors the marker-`M` listener already in the mini-player: window-level
 * keydown, skip text-entry targets, skip modifier chords (so Ctrl/Cmd+K stays
 * available to the browser), preventDefault on a match (the space bar would
 * otherwise scroll the page). A Space binding leaves a control reached with the
 * keyboard alone (#7005). A `role` element with its own Space handler must skip
 * an event that is already `defaultPrevented`.
 *
 * @param key      normalised token to match (e.g. 'Space', 'K'); empty/falsey disables.
 * @param handler  fired on a match.
 * @param enabled  gate the listener (default true).
 */
export function useKeyBinding(
  key: string,
  handler: () => void,
  enabled: boolean = true,
): void {
  useEffect(() => {
    if (!enabled || !key) return;
    function takes(e: KeyboardEvent): boolean {
      if (e.metaKey || e.ctrlKey || e.altKey) return false;
      if (normalizeKeyEvent(e) !== key) return false;
      if (key === 'Space' && spaceControl(e.target)) return !focusedByKeyboard;
      return !isTextEntryTarget(e.target);
    }
    function onKey(e: KeyboardEvent): void {
      if (!takes(e)) return;
      e.preventDefault(); // also stops the click a button would get on keyup
      handler();
    }
    /* A `role` element presses itself in its own handler, which runs before `onKey`: mark the
       event on the way down. A native control needs only the cancel in `onKey`. */
    function onKeyDownFirst(e: KeyboardEvent): void {
      const control = key === 'Space' ? spaceControl(e.target) : null;
      if (control && !control.matches('button, summary, input') && takes(e)) e.preventDefault();
    }
    window.addEventListener('keydown', onKey);
    window.addEventListener('keydown', onKeyDownFirst, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keydown', onKeyDownFirst, true);
    };
  }, [key, handler, enabled]);
}
