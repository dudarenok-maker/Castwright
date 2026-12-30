/* Plan 317 part 4 (#6597): the one rule for "are these two cast rows, in two books, the same
   person?". An equal link id alone is not enough: two characters can name one voice id and be
   nothing to each other.

   The file stands alone because both series-voice-group.ts and voice-uuid-fork.ts need the
   rule, and the first already imports the second: it imports neither, and reads no disk.

   "Don't reuse" is not part of the rule. It keeps the same person's voices apart, and
   `declineApart` (series-voice-group.ts) asks it separately. Here it only stops a link from tying
   two rows to one third character.

   The re-voice window has the same rule in src/lib/same-person.ts: change both together. */

import type { CharacterOutput } from '../handoff/schemas.js';
import { declinesVoice } from '../store/declined-voice.js';
import { normaliseNameKey } from '../util/safe-id.js';

/** The fields the rule reads. */
export type PersonRow = Pick<CharacterOutput, 'id' | 'name' | 'aliases'> & {
  voiceId?: string;
  sharedVoiceId?: string;
  ownVoiceId?: string;
  notLinkedTo?: Array<{ bookId: string; characterId: string }>;
  voiceUuid?: string;
  declinedVoiceFrom?: string[];
  declinedVoiceUuids?: string[];
};

/** A row and its book. The same place is the same character, also when it was read twice. */
export interface PersonAt<T extends PersonRow = PersonRow> {
  row: T;
  bookId: string;
}

/** The rows up a row's `matchedFrom` chain, nearest first. */
export type ChainOf = (from: PersonAt) => PersonAt[];

export interface PersonSide<T extends PersonRow> extends PersonAt<T> {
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

function vetoed(a: PersonAt, b: PersonAt): boolean {
  return notLinkedToPair(a.row, b.bookId, b.row.id) || notLinkedToPair(b.row, a.bookId, a.row.id);
}

/* Rule 1: a common name or alias. */
function sameName<T extends PersonRow>(a: PersonSide<T>, b: PersonSide<T>): boolean {
  if (BUCKET_IDS.has(a.row.id) || BUCKET_IDS.has(b.row.id)) return false;
  return intersects(tokensFor(a.row), tokensFor(b.row));
}

const samePlace = (a: PersonAt, b: PersonAt): boolean =>
  a.bookId === b.bookId && a.row.id === b.row.id;

/* Rule 2, second half (owner decision 2026-12-29): the links of both lead to one and the same third
   character. A mark between any two rows this joins ends it, and so do a declined link and a
   narrator or "unknown" row. */
function linkedToOne(a: PersonAt, b: PersonAt, chainOf: ChainOf): boolean {
  if (BUCKET_IDS.has(a.row.id) || BUCKET_IDS.has(b.row.id)) return false;
  const [fromA, fromB] = [a, b].map((start) => {
    const path = [start];
    for (const next of chainOf(start)) {
      if (BUCKET_IDS.has(next.row.id)) break;
      const parts = (p: PersonAt): boolean =>
        vetoed(p, next) || declinesVoice(p.row, { bookId: next.bookId, voiceUuid: next.row.voiceUuid });
      if (path.some(parts)) break;
      path.push(next);
    }
    return path;
  });
  const meetA = fromA.findIndex((x) => fromB.some((y) => samePlace(x, y)));
  if (meetA < 0) return false;
  const meetB = fromB.findIndex((y) => samePlace(fromA[meetA], y));
  return !fromA.slice(0, meetA).some((x) => fromB.slice(0, meetB).some((y) => vetoed(x, y)));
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

/* The veto and rule 1 only: two rows with one id in an old library can be two people. */
export function sameByName<T extends PersonRow>(a: PersonSide<T>, b: PersonSide<T>): boolean {
  return !vetoed(a, b) && sameName(a, b);
}

/* `a` is the row a series write starts at, `b` the other row. Not symmetric,
   because of rule 5. */
export function samePerson<T extends PersonRow>(
  a: PersonSide<T>,
  b: PersonSide<T>,
  chainOf: ChainOf,
): boolean {
  if (vetoed(a, b)) return false;
  if (sameByNameOrRow(a, b)) return true; // rules 1 and 3
  if (chainOf(a).some((x) => samePlace(x, b)) || chainOf(b).some((x) => samePlace(x, a))) return true; // rule 2
  if (linkedToOne(a, b, chainOf)) return true; // rule 2, second half
  if (a.linkId !== b.linkId) return false;
  if (sharesOnPurpose(a) && sharesOnPurpose(b)) return true; // rule 4
  /* Rule 5: `b` once left a share with `a` (#6283), and a re-voice of `a` puts it back. */
  return !!b.row.ownVoiceId && b.row.ownVoiceId === b.row.voiceId && b.linkId === a.row.id;
}
