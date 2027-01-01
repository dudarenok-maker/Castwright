/* #6735 -- a confirmed book shows no cast.json: is the file hidden, or was there never one? A book
   imported from a backup made before 1.19.0 is confirmed and has none: that backup left out the
   cast and the analysed lines. So a file that only an analysis, or a re-parse of an analysed book,
   leaves is the proof that a cast was there. Not the segments of a chapter: the old backup carries
   them. A list with no lines is no proof: a chapter change can write one in such a book. */

import { existsSync } from 'node:fs';
import { castIdHistoryPath } from '../store/cast-id-history.js';
import { castJsonPath, castReuseCarryoverJsonPath, manuscriptEditsJsonPath } from './paths.js';
import { onRecheck } from './rename-optional.js';
import { readJson } from './state-io.js';

/** One look; `hadCast` takes two. */
export async function castLeftProof(dir: string): Promise<boolean> {
  if ([castJsonPath, castIdHistoryPath, castReuseCarryoverJsonPath].some((path) => existsSync(path(dir)))) return true;
  try {
    return !!(await readJson<{ sentences?: unknown[] }>(manuscriptEditsJsonPath(dir)))?.sentences?.length;
  } catch {
    return true; // there, but damaged or busy
  }
}

export const hadCast = (dir: string): Promise<boolean> => onRecheck(() => castLeftProof(dir));
