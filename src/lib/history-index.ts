/* #7083 — the router counts history entries in `history.state.idx`, and undoes a blocked Back or
   Forward by the difference. An entry it did not make (a plain `#/…` link, a typed address, a
   bookmark) has no count: a move to one is not blocked, and a move from one is undone by
   `go(0)`, which reloads the page. So every entry gets its right count before the router sees it. */

/* `navigation` is missing in Safari before 26.2 and Firefox before 147. */
const entryNow = () => window.navigation?.currentEntry ?? null;
const countNow = (): unknown => window.history.state?.idx;

let held: number | null = null;
let heldKey: string | null = null;
let covered = false;

/** While the merge cover is up, the router does not hear of a move that leaves the count as it
    was, such as the address already shown entered again: it could only undo one by `go(0)`, a
    reload. The returned function ends that. */
export function ignoreMovesOfZero(): () => void {
  covered = true;
  return () => void (covered = false);
}

/** Call before the router is made, so that this hears `popstate` first. The returned function
    notes the entry the page is on; call it after each of the router's own navigations. */
export function countHistoryEntries(): () => void {
  const setCount = (idx: number) =>
    window.history.replaceState({ ...window.history.state, idx }, '');
  /* Entries from before this load may have any count up to their place, or none. The router would
     give this one 0, which the first entry has. */
  if (countNow() == null) setCount(window.history.length - 1);

  const look = (idx: number) => ({
    idx,
    /* What the router reads here: nothing on an entry that has no count. */
    own: countNow() as number | null | undefined,
    entry: entryNow(),
    length: window.history.length,
    href: window.location.href,
  });
  let on = look(countNow() as number);
  const note = () => {
    on = look((countNow() as number | null | undefined) ?? on.idx);
  };
  const count = () => {
    const entry = entryNow();
    /* `index` is live: it stays right when the browser drops its oldest entry. */
    if (entry && on.entry)
      return entry.key === on.entry.key ? on.idx : on.idx + entry.index - on.entry.index;
    if (countNow() != null) return null;
    if (window.history.length !== on.length) return on.idx + 1;
    /* A link to the address already shown replaces its entry. Otherwise this may be an old entry
       on either side: leave it as the router would find it. */
    return window.location.href === on.href ? on.idx : null;
  };
  window.addEventListener(
    'popstate',
    (event) => {
      const idx = count();
      if (idx !== null && idx !== countNow()) setCount(idx);
      /* Still no count: the router lets the page go there, so there is nothing to go back to. */
      if (countNow() == null) held = null;
      /* The router takes an entry without a count for 0 when it works out a move. */
      if (covered && countNow() === (on.own ?? 0)) event.stopImmediatePropagation();
      note();
    },
    true,
  );
  return note;
}

const QUIET_MS = 150;
const LANDS_WITHIN_MS = 1000;
const GIVE_UP_MS = 3000;

let returning = false;
const onHeldEntry = () => held !== null && countNow() === held;
/* An address entered after a second Back replaces all that was ahead, the held entry too. */
const heldGone = () =>
  heldKey !== null && !window.navigation!.entries().some((e) => e.key === heldKey);

/** True when `holdHistoryEntry`'s own move back arrives at the held entry. */
export const isReturnToHeldEntry = () => returning && onHeldEntry();

/* Resolves false when no `popstate` came within `ms`. */
const nextMove = (ms: number) =>
  new Promise<boolean>((resolve) => {
    const done = (moved: boolean) => {
      clearTimeout(timer);
      window.removeEventListener('popstate', landed);
      resolve(moved);
    };
    const landed = () => done(true);
    const timer = setTimeout(done, ms, false);
    window.addEventListener('popstate', landed);
  });
const go = (by: number) => {
  const landed = nextMove(LANDS_WITHIN_MS);
  window.history.go(by);
  return landed;
};

async function goBackToHeldEntry() {
  returning = true;
  const end = Date.now() + GIVE_UP_MS;
  let gap = Infinity;
  try {
    while (Date.now() < end) {
      /* The router may be undoing a move: let all of them land first. */
      if (await nextMove(QUIET_MS)) continue;
      const at = countNow();
      if (held === null || typeof at !== 'number' || at === held || heldGone()) return;
      const by = held - at;
      /* Without `navigation` a gone entry is not seen: give up when a round got no closer. */
      if (heldKey === null) {
        if (Math.abs(by) >= gap) return;
        gap = Math.abs(by);
      }
      /* Without `navigation` a count can be too high, and the move then goes nowhere. One step
         that way still gets closer. A move that did not land is not repeated. */
      if (!(await go(by)) && (Math.abs(by) === 1 || !(await go(Math.sign(by))))) return;
    }
  } finally {
    returning = false;
  }
}

/** Remember the entry the page is on. The returned function goes back to it when the page is on
    another one: a second Back that comes before the router has undone the first gets past it.
    Bounded, so that a caller is never kept waiting for good. */
export function holdHistoryEntry(): () => Promise<void> | undefined {
  const entry = typeof window === 'undefined' ? null : countNow();
  held = typeof entry === 'number' ? entry : null;
  heldKey = held === null ? null : (entryNow()?.key ?? null);
  return () => (held === null || onHeldEntry() ? undefined : goBackToHeldEntry());
}
