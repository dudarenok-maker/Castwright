/* Name/decline comparators shared by the cast merge and the single re-analysis
   matcher (#4031). A leaf: imports nothing from store/. */

import { FEMALE_BUCKET_ID, MALE_BUCKET_ID } from '../analyzer/fold-minor-cast.js';
import { NARRATOR_CHARACTER_IDS } from '../analyzer/narrator-identity.js';

/** The catch-all entries "Unknown male" and "Unknown female". */
export const isCatchAllId = (id: string): boolean => id === MALE_BUCKET_ID || id === FEMALE_BUCKET_ID;

/** Surname-tolerant name comparison for the name-fallback (#2536). Two
    normalised names match when identical (unchanged exact behaviour) OR one is
    a strict token-superset of the other by exactly one TRAILING token — same
    leading token(s), the longer side carrying exactly one extra trailing token.
    That is the shape of a character gaining or losing a surname token between
    analyzer runs ("бранн уир" vs "бранн"): `normaliseForMatch` already
    lowercase/whitespace-collapses, so `split(' ')` yields the token sequence.

    Deliberately token-count-only, never general edit-distance/similarity: a
    similarity measure could weld two genuinely different characters whose names
    merely resemble each other, and token-count + strict-leading-prefix keeps
    that from happening (#2536 decision — surname-aware, not fuzzy). */
export function surnameTolerantMatch(a: string, b: string): boolean {
  if (a === b) return true;
  const ta = a.split(' ');
  const tb = b.split(' ');
  const shorter = ta.length < tb.length ? ta : tb;
  const longer = ta.length < tb.length ? tb : ta;
  if (longer.length !== shorter.length + 1) return false;
  for (let i = 0; i < shorter.length; i++) {
    if (shorter[i] !== longer[i]) return false;
  }
  return true;
}

/** True when `c` declined, in its notLinkedTo, the series link `other` carries
    in matchedFrom. That decline is cross-book, so the id-keyed
    `notLinkedToId` check cannot see it; but a collapse keeps one row and would hand the declined link
    to the survivor, for the next run's linker to land (#3965). Matched on the
    link's own (bookId, characterId); a bare string matches by characterId. */
export function declinesLinkOf(c: Record<string, unknown>, other: Record<string, unknown>): boolean {
  const mf = other.matchedFrom as { bookId?: unknown; characterId?: unknown } | undefined;
  if (!mf || typeof mf.characterId !== 'string' || !Array.isArray(c.notLinkedTo)) return false;
  return (c.notLinkedTo as unknown[]).some((entry) => {
    if (typeof entry === 'string') return entry === mf.characterId;
    if (!entry || typeof entry !== 'object') return false;
    const e = entry as { bookId?: unknown; characterId?: unknown };
    return e.characterId === mf.characterId && (e.bookId === undefined || e.bookId === mf.bookId);
  });
}

const declineKeyOf = (e: unknown): string =>
  e && typeof e === 'object'
    ? JSON.stringify([(e as { bookId?: unknown }).bookId, (e as { characterId?: unknown }).characterId])
    : `s:${String(e)}`;

/** `a` plus the entries of `b` it lacks, deduped by (bookId, characterId); a
    bare-string entry dedupes by its value. Never mutates either input. */
export function unionNotLinkedTo(a: unknown[] | undefined, b: unknown[]): unknown[] {
  const keyOf = declineKeyOf;
  const out = [...(a ?? [])];
  const seen = new Set(out.map(keyOf));
  for (const e of b) {
    const k = keyOf(e);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(e);
  }
  return out;
}

/** #4988 - how strongly an entry counts as the user's own mark. */
const declineRankOf = (e: unknown): number => {
  const origin = e && typeof e === 'object' ? (e as { origin?: unknown }).origin : undefined;
  if (origin === 'user') return 2;
  return origin === 'inherited' ? 0 : 1;
};

/** #4988 - `unionNotLinkedTo` for folding one persisted row into another: for a
    pair both rows hold, the `origin: 'user'` entry wins, then the one with no
    origin (a legacy entry, or another writer's), then `'inherited'`, whichever
    row was listed first. */
export function unionKeepingUserMarks(a: unknown[] | undefined, b: unknown[]): unknown[] {
  const best = new Map<string, unknown>();
  for (const e of [...(a ?? []), ...b]) {
    const k = declineKeyOf(e);
    if (!best.has(k) || declineRankOf(e) > declineRankOf(best.get(k))) best.set(k, e);
  }
  return unionNotLinkedTo(a, b).map((e) => best.get(declineKeyOf(e)));
}

type SeriesLink = { bookId?: unknown; characterId?: unknown };

/** #6853 — two `matchedFrom` links to the same earlier entry. A link with no `bookId` names no
    entry, so only an identical one matches it. */
export function sameSeriesEntry(a: unknown, b: unknown): boolean {
  const x = a as SeriesLink | null | undefined;
  const y = b as SeriesLink | null | undefined;
  if (typeof x?.bookId !== 'string') return JSON.stringify(a) === JSON.stringify(b);
  return x.bookId === y?.bookId && x.characterId === y.characterId;
}

/** A link with no `characterId` means the row's own id. */
export function withCharacterId(link: unknown, rowId: string): unknown {
  const l = link as SeriesLink | null | undefined;
  return typeof l?.bookId === 'string' && l.characterId === undefined ? { ...l, characterId: rowId } : link;
}

/** A row's series link and voice, which only move together. The three marks say where the voice
    is from, so they go with it. */
export const SERIES_VOICE_FIELDS = [
  'matchedFrom',
  'linkedVoice',
  'sharedVoiceId',
  'ownVoiceId',
  'voiceId',
  'voiceUuid',
  'voiceState',
  'ttsEngine',
  'voiceStyle',
  'overrideTtsVoices',
  'overrideTtsVoice',
] as const;

/** #6853 — `target` takes `from`'s series link and voice, whole. */
export function takeSeriesVoice(target: object, from: object): void {
  const t = target as Record<string, unknown>;
  const f = from as Record<string, unknown>;
  for (const k of SERIES_VOICE_FIELDS) {
    if (f[k] === undefined) delete t[k];
    else t[k] = f[k];
  }
}

type Rec = Record<string, unknown>;

/** #6853 — the row holds "Don't reuse" or "not the same person" for the earlier entry that
    `from` is linked to. */
export function refusesLink(r: Rec, from: Rec): boolean {
  const link = from.matchedFrom as SeriesLink;
  const holds = (list: unknown, v: unknown): boolean => Array.isArray(list) && list.includes(v);
  return (
    holds(r.declinedVoiceFrom, link.bookId) ||
    holds(r.declinedVoiceUuids, from.voiceUuid) ||
    (Array.isArray(r.notLinkedTo) && r.notLinkedTo.some((e) => sameSeriesEntry(e, link)))
  );
}

/** #6889 — a voice somebody picked for the row. An engine, a persona or `voiceState` alone is
    none: every profile save writes `voiceState: 'tuned'`. Nor is a `voiceId` that is the row's own
    id (#7033), on a row without a series link: the app leaves that behind when it removes one. On a
    linked row it is the earlier character's id, often the same one. */
export function hasPickedVoice(r: Rec): boolean {
  return (
    !!((r.voiceId && (r.voiceId !== r.id || r.matchedFrom)) || r.voiceUuid || r.overrideTtsVoice) ||
    Object.keys((r.overrideTtsVoices as object | null | undefined) ?? {}).length > 0
  );
}

/** #6889 — an entry a user may have edited takes the series link and voice of its namesake `from`,
    unless it has a link or a picked voice, or refuses that earlier entry.
    An engine, a persona and a lock it holds stay. */
export function giveSeriesVoice(target: Rec, from: Rec): void {
  if (target.matchedFrom != null || hasPickedVoice(target)) return;
  if (refusesLink(target, from)) return;
  const { ttsEngine, voiceStyle, voiceState } = target;
  takeSeriesVoice(target, from);
  if (ttsEngine) target.ttsEngine = ttsEngine;
  if (voiceStyle) target.voiceStyle = voiceStyle;
  if (voiceState === 'locked') target.voiceState = voiceState;
}

/** #6853 — `neutral` means the text did not say, so a known gender replaces it, but never on the
    narrator and (#6889) not once there is audio of one of the merged entries `ids`. A catch-all
    also holds people whose gender is not known, so its own gender is none. */
export function takesKnownGender(
  row: { id: string; gender?: unknown },
  gender: unknown,
  ids: readonly string[],
  hasAudio: (id: string) => boolean,
): boolean {
  return (
    row.gender === 'neutral' &&
    (gender === 'male' || gender === 'female') &&
    !NARRATOR_CHARACTER_IDS.includes(row.id) &&
    !ids.some(isCatchAllId) &&
    !ids.some(hasAudio)
  );
}
