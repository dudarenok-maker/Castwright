/* Plan 317 part 4: are two cast rows, in two books, the same person? The rule of the server's
   series re-voice, so the re-voice window shows one row for what one request writes. An equal
   link id alone is not enough: two characters can name one voice id and be nothing to each other.

   "Don't reuse" is not part of the rule. It keeps the same person's voices apart, and
   `mergeSeriesCast` asks it separately. */

import type { Character } from './types';
/* No imports of its own, so it is safe in the browser: the same name key as the server's. */
import { normaliseNameKey } from '../../server/src/util/safe-id';

export interface PersonSide {
  row: Character;
  bookId: string;
  /** The id the row's voice is written under, worked out among its own book's rows. */
  linkId: string;
  /** `nameKeysOf(row)`. */
  nameKeys: ReadonlySet<string>;
}

/* The narrator and the two "unknown" rows: their names say nothing about who they are. */
const BUCKET_IDS = new Set(['unknown-male', 'unknown-female', 'narrator']);

export const nameKeysOf = (c: Character): ReadonlySet<string> =>
  new Set([c.name, ...(c.aliases ?? [])].map(normaliseNameKey).filter(Boolean));

function sameName(a: PersonSide, b: PersonSide): boolean {
  if (BUCKET_IDS.has(a.row.id) || BUCKET_IDS.has(b.row.id)) return false;
  return [...a.nameKeys].some((k) => b.nameKeys.has(k));
}

/** Is either of the two marked "Not the same character" as the other? */
export function markedDifferent(a: PersonSide, b: PersonSide): boolean {
  const marks = (from: PersonSide, to: PersonSide) =>
    (from.row.notLinkedTo ?? []).some(
      (p) => p.bookId === to.bookId && p.characterId === to.row.id,
    );
  return marks(a, b) || marks(b, a);
}

/* On its link id's voice on purpose, or that character itself. */
const sharesOnPurpose = ({ row, linkId }: PersonSide): boolean =>
  (!!row.sharedVoiceId && row.sharedVoiceId === row.voiceId) || row.id === linkId;

/** `a` is the row a request starts at, `b` the other row. `leadsTo(from, to)`: does the
    `matchedFrom` chain of `from` reach `to`? Not symmetric, because of the last rule. */
export function samePerson<T extends PersonSide>(
  a: T,
  b: T,
  leadsTo: (from: T, to: T) => boolean,
): boolean {
  if (markedDifferent(a, b)) return false;
  if (sameName(a, b)) return true;
  if (leadsTo(a, b) || leadsTo(b, a)) return true;
  if (a.linkId !== b.linkId) return false;
  if (a.row.id === b.row.id) return true; // the same row in another book
  if (sharesOnPurpose(a) && sharesOnPurpose(b)) return true;
  /* #6283: `b` once left a share with `a`, and re-voicing `a` puts it back. */
  return !!b.row.ownVoiceId && b.row.ownVoiceId === b.row.voiceId && b.linkId === a.row.id;
}
