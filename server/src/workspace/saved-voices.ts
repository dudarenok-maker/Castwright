/* #6868 -- the voices a Re-parse left waiting (cast-reuse-carryover.json), and the ONE
   check for a DAMAGED one. A damaged file is not an empty one: its voices are still in it,
   so no reader may take it for "none", and no writer may replace or delete it. An analysis
   stops and asks; what replaces the file keeps it under another name first. */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { renameWithRetry } from './atomic-rename.js';
import { castReuseCarryoverJsonPath } from './paths.js';
import { onRecheck } from './rename-optional.js';
import { readJson } from './state-io.js';

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/* A row the analysis can carry: a hand edit that leaves one it cannot (or a slot that is
   not a slot) would cost that character her voice, or stop the run with a crash. */
const usableRow = (row: unknown): boolean =>
  isObject(row) &&
  typeof row.id === 'string' &&
  row.id !== '' && // as `checkPortableCast`: an import places what one of the two accepts
  (row.name === undefined || typeof row.name === 'string') &&
  (row.aliases == null || (Array.isArray(row.aliases) && row.aliases.every((a) => typeof a === 'string'))) &&
  (['voiceId', 'voiceUuid'] as const).every((k) => row[k] == null || typeof row[k] === 'string') &&
  (row.overrideTtsVoices == null ||
    (isObject(row.overrideTtsVoices) &&
      Object.values(row.overrideTtsVoices).every((slot) => slot == null || isObject(slot))));

/** Whether a parsed cast-reuse-carryover.json (null when it is not JSON) is damaged. An empty
    `characters` list is a file with no voices, not a damaged one. */
export const savedVoicesDamaged = (value: unknown): boolean =>
  !isObject(value) || !Array.isArray(value.characters) || !value.characters.every(usableRow);

/* A leading BOM is allowed, as `readJson` allows it. */
const parse = (text: string): unknown => {
  try {
    return JSON.parse(text.replace(/^\ufeff/, ''));
  } catch {
    return null;
  }
};

/** `savedVoicesDamaged` for the file's text. */
export const savedVoicesTextDamaged = (text: string): boolean => savedVoicesDamaged(parse(text));

export class SavedVoicesDamagedError extends Error {
  constructor() {
    super('cast-reuse-carryover.json is damaged');
    this.name = 'SavedVoicesDamagedError';
  }
}

/** The waiting file, null when there is none. Throws `SavedVoicesDamagedError` for a damaged one
    and the read's own error for one that cannot be read. `recheck`: absent only at two looks. */
export async function readSavedVoices<T extends { characters?: unknown[] }>(
  bookDir: string,
  recheck = true,
): Promise<T | null> {
  const path = castReuseCarryoverJsonPath(bookDir);
  let value: unknown;
  try {
    const look = () => readJson<unknown>(path);
    value = await (recheck ? onRecheck(look) : look());
  } catch (e) {
    if ((e as Error)?.name === 'SyntaxError') throw new SavedVoicesDamagedError();
    throw e;
  }
  if (value === null) {
    // Absent, or the bytes `null`; a plain read decides.
    try {
      value = parse(await readFile(path, 'utf8'));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }
  if (savedVoicesDamaged(value)) throw new SavedVoicesDamagedError();
  return value as T;
}

/** Keep a damaged waiting file beside the book's other files under a name of its own, which
    nothing reads and no later one takes. A good file stays where it is. One that cannot be read
    may be damaged: that throws, or with `orUnreadable`, for a caller about to write or delete at
    that path, it is kept aside too. CALLER HOLDS THE CAST LOCK. */
export async function setAsideDamagedSavedVoices(
  bookDir: string,
  { orUnreadable = false } = {},
): Promise<boolean> {
  try {
    await readSavedVoices(bookDir);
    return false;
  } catch (e) {
    if (!orUnreadable && !(e instanceof SavedVoicesDamagedError)) throw e;
  }
  const path = castReuseCarryoverJsonPath(bookDir);
  const stamp = new Date().toISOString().replace(/[-:]|\.\d+/g, '');
  let kept: string;
  do {
    kept = path.replace(/\.json$/, `.damaged-${stamp}-${randomBytes(4).toString('hex')}.json`);
  } while (existsSync(kept));
  await renameWithRetry(path, kept);
  return true;
}
