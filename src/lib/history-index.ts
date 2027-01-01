/* #7083 — the router counts history entries in `history.state.idx`, and undoes a blocked Back or
   Forward by the difference. An entry it did not make (a plain `#/…` link, a typed address, a
   bookmark) has no count: a move to one is not blocked, and a move from one is undone by
   `go(0)`, which reloads the page. So such an entry gets its count as it is made. */

/** Call before the router is made, so that this hears `popstate` first. The returned function
    notes the entry the page is on; call it after each of the router's own navigations. */
export function countHistoryEntries(): () => void {
  let on = { idx: 0, href: '' };
  const note = () => {
    on = { idx: window.history.state?.idx ?? on.idx, href: window.location.href };
  };
  window.addEventListener(
    'popstate',
    () => {
      const { state } = window.history;
      if (state?.idx == null) {
        /* A link to the address already shown replaces its entry; any other adds the next one. */
        const idx = window.location.href === on.href ? on.idx : on.idx + 1;
        window.history.replaceState({ ...state, idx }, '');
      }
      note();
    },
    true,
  );
  return note;
}

let held: number | null = null;

/** True on the entry the page was on when `holdHistoryEntry` was last called. */
export const onHeldEntry = () => held !== null && window.history.state?.idx === held;

/** Remember the entry the page is on. The returned function goes back to it when the page is on
    another one: a second Back that comes before the router has undone the first gets past it.
    Bounded, so that a caller is never kept waiting for good. */
export function holdHistoryEntry(): () => Promise<void> | undefined {
  const entry: unknown = typeof window === 'undefined' ? null : window.history.state?.idx;
  held = typeof entry === 'number' ? entry : null;
  const goBack = async () => {
    for (let i = 0; i < 20 && !onHeldEntry(); i++) {
      /* The router may be undoing a move: let it land first. */
      await new Promise((resolve) => setTimeout(resolve, 50));
      const at: unknown = window.history.state?.idx;
      if (held !== null && typeof at === 'number' && at !== held) window.history.go(held - at);
    }
  };
  return () => (held === null || onHeldEntry() ? undefined : goBack());
}
