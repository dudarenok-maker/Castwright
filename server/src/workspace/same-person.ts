/* Plan 317 part 4 (#6597): the one rule for "are these two cast rows, in two books, the same
   person?". An equal link id alone is not enough: two characters can name one voice id and be
   nothing to each other.

   The file stands alone because both series-voice-group.ts and voice-uuid-fork.ts need the
   rule, and the first already imports the second: it imports neither, and reads no disk.

   "Don't reuse" is not part of the rule. It keeps the same person's voices apart, and
   `declineApart` (series-voice-group.ts) asks it separately. */

import type { CharacterOutput } from '../handoff/schemas.js';
import { normaliseNameKey } from '../util/safe-id.js';

/** The fields the rule reads. */
export type PersonRow = Pick<CharacterOutput, 'id' | 'name' | 'aliases'> & {
  voiceId?: string;
  sharedVoiceId?: string;
  ownVoiceId?: string;
  notLinkedTo?: Array<{ bookId: string; characterId: string }>;
};

export interface PersonSide<T extends PersonRow> {
  row: T;
  bookId: string;
  /** `voiceLinkId(asRejoining(row), rows)`, worked out by the caller against the row's book. */
  linkId: string;
}

/** The narrator and the two "unknown" rows: their names say nothing about who they are. */
export const BUCKET_IDS = new Set(['unknown-male', 'unknown-female', 'narrator']);

/* Cross-book match key, shared with plan-94 series-prior dedup +
   cast-series-patch. Plan 219 moved it to the Unicode-exact `normaliseNameKey`
   (was `[^a-z0-9]`, which erased Cyrillic). */
export function tokensFor(c: Pick<PersonRow, 'name' | 'aliases'>): Set<string> {
  const out = new Set<string>();
  for (const s of [c.name, ...(c.aliases ?? [])]) {
    const t = normaliseNameKey(s);
    if (t) out.add(t);
  }
  return out;
}

export function intersects(a: Set<string>, b: Set<string>): boolean {
  for (const t of a) if (b.has(t)) return true;
  return false;
}

/** Is `c` marked "Not the same character" as that row? */
export function notLinkedToPair(
  c: Pick<PersonRow, 'notLinkedTo'>,
  otherBookId: string,
  otherCharacterId: string,
): boolean {
  return (c.notLinkedTo ?? []).some((p) => p.bookId === otherBookId && p.characterId === otherCharacterId);
}

function vetoed<T extends PersonRow>(a: PersonSide<T>, b: PersonSide<T>): boolean {
  return notLinkedToPair(a.row, b.bookId, b.row.id) || notLinkedToPair(b.row, a.bookId, a.row.id);
}

/* Rule 1: a common name or alias. */
function sameName<T extends PersonRow>(a: PersonSide<T>, b: PersonSide<T>): boolean {
  if (BUCKET_IDS.has(a.row.id) || BUCKET_IDS.has(b.row.id)) return false;
  return intersects(tokensFor(a.row), tokensFor(b.row));
}

/* Rule 3: the same row in another book. */
function sameRow<T extends PersonRow>(a: PersonSide<T>, b: PersonSide<T>): boolean {
  return a.linkId === b.linkId && a.row.id === b.row.id;
}

/* Rule 4's half: this row is on its link id's voice on purpose, or is that character. */
function sharesOnPurpose<T extends PersonRow>({ row, linkId }: PersonSide<T>): boolean {
  return (!!row.sharedVoiceId && row.sharedVoiceId === row.voiceId) || row.id === linkId;
}

/* The veto and rules 1 and 3 only: what still holds between two rows when the character in the
   middle of their link chain is gone. */
export function sameByNameOrRow<T extends PersonRow>(a: PersonSide<T>, b: PersonSide<T>): boolean {
  return !vetoed(a, b) && (sameName(a, b) || sameRow(a, b));
}

/* `a` is the row a series write starts at, `b` the other row. `leadsTo(from, to)`: does the
   `matchedFrom` chain of `from` reach `to`? Not symmetric, because of rule 5. */
export function samePerson<T extends PersonRow>(
  a: PersonSide<T>,
  b: PersonSide<T>,
  leadsTo: (from: T, to: T) => boolean,
): boolean {
  if (vetoed(a, b)) return false;
  if (sameByNameOrRow(a, b)) return true; // rules 1 and 3
  if (leadsTo(a.row, b.row) || leadsTo(b.row, a.row)) return true; // rule 2
  if (a.linkId !== b.linkId) return false;
  if (sharesOnPurpose(a) && sharesOnPurpose(b)) return true; // rule 4
  /* Rule 5: `b` once left a share with `a` (#6283), and a re-voice of `a` puts it back. */
  return !!b.row.ownVoiceId && b.row.ownVoiceId === b.row.voiceId && b.linkId === a.row.id;
}
