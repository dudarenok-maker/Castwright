/* #6866 — the page takes no input while characters are being merged: an edit made then is
   saved from rows that still hold the merged-away character. Everything under <body> is made
   inert (the app root and the portals beside it) and keys are swallowed before any shortcut
   sees them. The merge cover (data-page-lock-cover) is left alone. Playback is not touched. */

const stopKey = (e: KeyboardEvent) => {
  e.stopImmediatePropagation();
  /* Browser chords (reload, developer tools) keep working. */
  if (!e.ctrlKey && !e.metaKey && !e.altKey && !/^F\d+$/.test(e.key)) e.preventDefault();
};
/* Reload, close, and back out of the app: the browser asks first. */
const askBeforeLeaving = (e: BeforeUnloadEvent) => e.preventDefault();
const KEY_EVENTS = ['keydown', 'keypress', 'keyup'] as const;

/* The control may stay disabled until its owner is done with the failure, so wait for that.
   Focus that the user or the page has moved meanwhile stays where it is. */
export function giveFocusBack(to: HTMLElement) {
  const signs = ['pointerdown', 'keydown', 'focusin'] as const;
  const observer = new MutationObserver(() => restore());
  const stop = () => {
    observer.disconnect();
    for (const type of signs) window.removeEventListener(type, stop, true);
  };
  const restore = () => {
    if (to.matches(':disabled')) return;
    stop();
    const now = document.activeElement;
    if (to.isConnected && (!now || now === document.body)) to.focus();
  };
  observer.observe(to, { attributeFilter: ['disabled'] });
  for (const type of signs) window.addEventListener(type, stop, true);
  restore();
}

/** Block the page; the returned function unblocks it and gives focus back. */
export function lockPage(): () => void {
  if (typeof document === 'undefined') return () => {};
  const focused = document.activeElement as HTMLElement | null;
  /* Before the caller sends its queued saves: a field that saves on blur saves now. */
  focused?.blur?.();
  const made: Element[] = [];
  const inert = () => {
    for (const el of document.body.children) {
      if (el.hasAttribute('inert') || el.hasAttribute('data-page-lock-cover')) continue;
      el.setAttribute('inert', '');
      made.push(el);
    }
  };
  inert();
  const observer = new MutationObserver(inert);
  observer.observe(document.body, { childList: true });
  for (const type of KEY_EVENTS) window.addEventListener(type, stopKey, true);
  window.addEventListener('beforeunload', askBeforeLeaving);
  return () => {
    observer.disconnect();
    for (const type of KEY_EVENTS) window.removeEventListener(type, stopKey, true);
    window.removeEventListener('beforeunload', askBeforeLeaving);
    for (const el of made) el.removeAttribute('inert');
    /* Later: the owner re-renders first. */
    if (focused) setTimeout(() => giveFocusBack(focused), 0);
  };
}
