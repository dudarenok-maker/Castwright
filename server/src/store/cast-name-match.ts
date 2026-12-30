/* Name/decline comparators shared by the cast merge and the single re-analysis
   matcher (#4031). A leaf: imports nothing from store/. */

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

type SeriesLink = { bookId?: unknown; characterId?: unknown; confidence?: unknown };

/** #6853 — two `matchedFrom` links that carry the earlier character's ids, and the same ones. */
export function sameSeriesLink(a: unknown, b: unknown): boolean {
  const x = a as SeriesLink | null | undefined;
  const y = b as SeriesLink | null | undefined;
  return (
    typeof x?.bookId === 'string' &&
    typeof x.characterId === 'string' &&
    x.bookId === y?.bookId &&
    x.characterId === y.characterId
  );
}

/** The other link is to the same earlier character, with a higher confidence. */
export function surerSeriesLink(mine: unknown, other: unknown): boolean {
  return sameSeriesLink(mine, other) && Number((other as SeriesLink).confidence) > Number((mine as SeriesLink).confidence);
}

/** #6853 — the earlier-book rows one series link stands for, keyed by `seriesLinkKey`:
    `rows` is the linked row and the rows its own `matchedFrom` leads to; `declined` is
    every row those rows are marked "not the same person" as. */
export interface SeriesPerson {
  rows: readonly string[];
  declined: readonly string[];
}
export type SeriesPeople = ReadonlyMap<string, SeriesPerson>;

export const seriesLinkKey = (bookId: string, characterId: string): string => `${bookId}\u0000${characterId}`;

/** The rows a link stands for (`people` follows the earlier casts' own links); the linked row
    alone when `people` does not know it. Null for a link without both ids. */
export function seriesPersonOf(link: unknown, people?: SeriesPeople): SeriesPerson | null {
  const l = link as SeriesLink | null | undefined;
  if (typeof l?.bookId !== 'string' || typeof l.characterId !== 'string') return null;
  const key = seriesLinkKey(l.bookId, l.characterId);
  return people?.get(key) ?? { rows: [key], declined: [] };
}

/** #6853 — two links lead to the same earlier person: they share a row, and neither side holds
    a "not the same person" mark against a row of the other. */
export function linksToOnePerson(a: unknown, b: unknown, people?: SeriesPeople): boolean {
  if (sameSeriesLink(a, b)) return true;
  const x = seriesPersonOf(a, people);
  const y = seriesPersonOf(b, people);
  if (!x || !y) return false;
  return (
    x.rows.some((r) => y.rows.includes(r)) &&
    !x.declined.some((r) => y.rows.includes(r)) &&
    !y.declined.some((r) => x.rows.includes(r))
  );
}

/** A row's series link and voice, which only move together. */
export const SERIES_VOICE_FIELDS = [
  'matchedFrom',
  'voiceId',
  'voiceUuid',
  'voiceState',
  'ttsEngine',
  'voiceStyle',
  'overrideTtsVoices',
  'overrideTtsVoice',
] as const;

export function hasVoiceSlot(row: object): boolean {
  const r = row as { overrideTtsVoices?: object | null; overrideTtsVoice?: unknown };
  return !!r.overrideTtsVoice || Object.keys(r.overrideTtsVoices ?? {}).length > 0;
}

/** #6853 — `target` takes `from`'s link and voice, whole, when it has no voice of its own and
    `from` has one, or has neither and `from` has a link. Never a voice the user declined. */
export function takeSeriesVoice(
  target: object,
  from: object,
  declined: { from?: readonly string[]; uuids?: readonly string[] } = {},
): boolean {
  const t = target as Record<string, unknown>;
  const f = from as Record<string, unknown> & { matchedFrom?: SeriesLink | null; voiceUuid?: string };
  if (hasVoiceSlot(t)) return false;
  if (!hasVoiceSlot(f) && !(t.matchedFrom == null && f.matchedFrom != null)) return false;
  if (declined.from?.includes(String(f.matchedFrom?.bookId))) return false;
  if (f.voiceUuid && declined.uuids?.includes(f.voiceUuid)) return false;
  for (const k of SERIES_VOICE_FIELDS) {
    if (f[k] === undefined) delete t[k];
    else t[k] = f[k];
  }
  return true;
}
