/* #7007 -- `state.json`'s `voicesWaiting` note says that voices wait in
   cast-reuse-carryover.json, so a reader knows of them while a sync program or a virus
   scanner hides that file. */
import { castJsonPath } from './paths.js';
import { onRecheck } from './rename-optional.js';
import { readSavedVoices } from './saved-voices.js';
import { readJson } from './state-io.js';

type Held = { characters?: unknown[] } | null | undefined;

/** The note is there and neither file shows a row: the waiting voices are out of sight, and the
    book counts as one that could not be read. A cast with rows wins over a wrong note. */
export function waitingVoicesHidden(
  state: { voicesWaiting?: true } | null | undefined,
  cast: Held,
  carried: Held,
): boolean {
  return state?.voicesWaiting === true && !cast?.characters?.length && !carried?.characters?.length;
}

export class WaitingVoicesHiddenError extends Error {
  constructor() {
    super('the voices noted as waiting are not in sight');
    this.name = 'WaitingVoicesHiddenError';
  }
}

/** Whether the waiting file holds a row. One that is there but cannot be read, or is
    damaged, counts: it may hold voices. */
export async function voicesAreWaiting(bookDir: string): Promise<boolean> {
  try {
    return !!(await readSavedVoices(bookDir))?.characters?.length;
  } catch {
    return true;
  }
}

/** Whether cast.json holds a character. One that cannot be read does not count: the note
    stays, which is the safe side. */
export async function hasCastRows(bookDir: string): Promise<boolean> {
  try {
    const cast = await onRecheck(() => readJson<{ characters?: unknown }>(castJsonPath(bookDir)));
    return Array.isArray(cast?.characters) && cast.characters.length > 0;
  } catch {
    return false;
  }
}

/** The note for a `state.json` that replaces the book's own (a bundle, a snapshot), decided
    from the files and the note on disk, never from the incoming one. `noted` keeps it for a
    waiting file that is only out of sight. */
export async function noteAfterSwap(bookDir: string, noted: boolean): Promise<true | undefined> {
  if (await hasCastRows(bookDir)) return undefined;
  return noted || (await voicesAreWaiting(bookDir)) ? true : undefined;
}
