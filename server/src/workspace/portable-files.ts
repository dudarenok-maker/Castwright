/* #6396 (plan 316 §1) -- the cast files and the text corrections that travel in
   a portable bundle, and the two checks they must pass. One list, used by the
   packer and the importer. */

import type { CastCharacter } from '../tts/synthesise-chapter.js';

/** In the order they are written into the bundle; all live under `.audiobook/`. */
export const PORTABLE_CAST_FILES = [
  'cast.json',
  'cast-id-history.json',
  'cast-merges.json',
  'cast-merge-suggestions.json',
  'cast-reuse-carryover.json',
] as const;
export const PORTABLE_EDITS_FILE = 'manuscript-edits.json';

/** A leading BOM is allowed, as `readJson` allows it. */
function parseObject(bytes: Buffer): { value: Record<string, unknown> } | { problem: string } {
  let parsed: unknown;
  try {
    const text = bytes.toString('utf8');
    parsed = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return { problem: 'is not valid JSON' };
  }
  if (!isObject(parsed)) return { problem: 'is not a JSON object' };
  return { value: parsed };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The test for the files that are not checked: valid JSON, BOM allowed. */
export function isPortableJson(bytes: Buffer): boolean {
  try {
    const text = bytes.toString('utf8');
    JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    return true;
  } catch {
    return false;
  }
}

/** null = fine, else what is wrong. */
export function checkPortableCast(bytes: Buffer): string | null {
  const read = parseObject(bytes);
  if ('problem' in read) return read.problem;
  const { characters } = read.value;
  if (!Array.isArray(characters)) return 'has no characters array';
  const good = characters.every((row) => isObject(row) && typeof row.id === 'string' && row.id !== '');
  return good ? null : 'has a character without an id';
}

/** The parsed file when it passes `checkPortableCast`, else null. */
export function readPortableCast(bytes: Buffer): { characters: CastCharacter[] } | null {
  const read = parseObject(bytes);
  if ('problem' in read || checkPortableCast(bytes) !== null) return null;
  return read.value as unknown as { characters: CastCharacter[] };
}

/** null = fine, else what is wrong. */
export function checkPortableEdits(bytes: Buffer): string | null {
  const read = parseObject(bytes);
  if ('problem' in read) return read.problem;
  const { sentences } = read.value;
  return sentences === undefined || Array.isArray(sentences)
    ? null
    : 'has sentences that are not an array';
}
