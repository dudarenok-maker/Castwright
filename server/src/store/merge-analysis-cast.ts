/* The run-start prior-cast heal (`dedupePriorCastByName`) and the voice-field
   list the cast PUT preserves (`PRESERVED_VOICE_FIELDS`).

   Plan 291 (#4031) deleted this module's old fresh<->prior overlay
   (`mergeAnalysisResultWithExistingCast` & co): `matchFreshToPrior`
   (`match-fresh-to-prior.ts`) is the only fresh<->prior identity matcher, and
   `single-matcher.guard.test.ts` keeps it so. What is left collapses
   same-normalised-name rows INSIDE the prior cast; it never compares a fresh
   row to a prior one. */

import { isDeepStrictEqual } from 'node:util';
import { normaliseNameKey } from '../util/safe-id.js';
import { NARRATOR_CHARACTER_IDS } from '../analyzer/narrator-identity.js';
import { notLinkedToId } from './not-linked-to-scope.js';
import { pairKey } from './cast-merge-suggestions.js';
import {
  declinesLinkOf,
  giveSeriesVoice,
  hasPickedVoice,
  sameSeriesEntry,
  takesKnownGender,
  unionKeepingUserMarks,
  withCharacterId,
} from './cast-name-match.js';
import type { NotSamePersonRecord, StoredSuggestion } from './reanalysis-types.js';

/** Per-character fields owned by voice design / reuse, not by the analyzer. */
export const PRESERVED_VOICE_FIELDS = [
  'voiceId',
  'sharedVoiceId',
  'ownVoiceId',
  'linkedVoice',
  'voiceUuid',
  'voiceState',
  'matchedFrom',
  'overrideTtsVoices',
  'overrideTtsVoice',
  'ttsEngine',
  'voiceStyle',
  'notLinkedTo',
  'declinedVoiceFrom',
  'declinedVoiceUuids',
] as const;

type CastRecord = { id: string } & Record<string, unknown>;

/** A single character-id retirement: `from` is no longer live and has been
    superseded by `to`. Callers record these via `retireCharacterId`
    (`store/cast-id-history.ts`) at the route level, where `bookDir` is in
    scope — these functions stay pure/synchronous and never touch disk. */
export interface Retirement {
  from: string;
  to: string;
}

/** A character carries continuity worth rescuing when it has a non-generated
    voice state or any concrete voice/reuse field. */
function isVoicedOrReused(c: CastRecord): boolean {
  const state = c.voiceState;
  if (state === 'reused' || state === 'tuned' || state === 'locked') return true;
  // voiceUuid counts as a designed voice (srv-43): a voiceUuid-only row must be
  // carry-forward/bridge-eligible so the same-name collapse never routes a
  // bespoke voice through a survivor the merge then drops (Coalfall class).
  return Boolean(
    c.voiceId || c.matchedFrom || c.overrideTtsVoices || c.overrideTtsVoice || c.voiceUuid,
  );
}

/** Union two alias lists (case-insensitive dedup, original casing preserved,
    first-seen order). Returns undefined when the union is empty so we never
    write an empty array onto a row that had none. */
function unionAliases(a: unknown, b: unknown): string[] | undefined {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of [a, b]) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out.length ? out : undefined;
}

/** Voiced/reused characters present in `existing` but dropped by the fresh
    roster — i.e. the rows that carry-forward re-adds. Exposed so a caller can
    name them in a change-log entry. */
export function voicedSurvivorsDropped(
  existing: ReadonlyArray<CastRecord>,
  fresh: ReadonlyArray<{ id: string }>,
): Array<{ id: string; name?: string }> {
  if (!existing.length) return [];
  const freshIds = new Set(fresh.map((f) => f.id));
  return existing
    .filter((c) => !freshIds.has(c.id) && isVoicedOrReused(c))
    .map((c) => ({ id: c.id, name: typeof c.name === 'string' ? c.name : undefined }));
}

/** True when a row carries a concrete bespoke designed voice (not merely a
    reuse link). Used so the same-name collapse never drops a designed voice in
    favour of a reuse-linked sibling (2026-07-14 Coalfall voice-strip class). */
function hasBespokeVoice(c: CastRecord): boolean {
  return hasPickedVoice({ ...c, voiceId: undefined });
}

/** How much of a voice: a designed voice, then only a link or a voiceId, then nothing. */
function voiceStrength(c: CastRecord): number {
  return hasBespokeVoice(c) ? 2 : c.matchedFrom || hasPickedVoice(c) ? 1 : 0;
}

/** Voice strength for same-name collapse. locked > tuned > any bespoke voice
    (even voiceState generated/absent) > reuse link > other-voiced > none. */
function priorVoiceRank(c: CastRecord): number {
  if (c.voiceState === 'locked') return 5;
  if (c.voiceState === 'tuned') return 4;
  if (hasBespokeVoice(c)) return 3;
  if (c.voiceState === 'reused') return 2;
  if (isVoicedOrReused(c)) return 1;
  return 0;
}

/** True when the group holds a recorded not-the-same-person decision: a row's
    notLinkedTo naming another member's id, a row's own same-book self-edge (the
    seed's copy of a rejected pair), or one row declining the series link
    another carries in matchedFrom (`declinesLinkOf`). Conservative: any such
    decision blocks collapsing the whole group, mirroring Tier-1's gender-conflict
    skip. The id checks go through the shared book-scoped `notLinkedToId` (#3965):
    a cross-book edge copied onto an id-drifted twin is not a decision between
    these rows, but a same-book edge (reject-orphan's) still blocks. */
function groupHasNotLinkedEdge(
  group: ReadonlyArray<CastRecord>,
  currentBookId: string | undefined,
): boolean {
  for (const c of group) {
    for (const other of group) {
      // `other === c` is deliberate: a row's own same-book self-edge is the
      // seed's surviving record of a rejected pair (reject-orphan writes its edge
      // onto the live character, and the seed's name bridge copies it onto the
      // re-minted orphan), and fusing the pair would delete that rejection.
      // The book scope still drops a cross-book self-id.
      if (notLinkedToId(c as Record<string, unknown>, other.id, currentBookId)) return true;
      if (other !== c && declinesLinkOf(c, other)) return true;
    }
  }
  return false;
}

/** True when the group holds both a male and a female row: two people under one name, as in
    the dedup's Tier 1 (#6853). `neutral` alone settles nothing either way. */
function groupHoldsBothGenders(group: ReadonlyArray<CastRecord>): boolean {
  return group.some((c) => c.gender === 'male') && group.some((c) => c.gender === 'female');
}

/** `a` plus the strings of `b` it lacks (a decline-marker list); non-array `b`
    contributes nothing. Never mutates either input. */
function unionStrings(a: string[] | undefined, b: unknown): string[] | undefined {
  if (!Array.isArray(b)) return a;
  const out = [...(a ?? [])];
  for (const e of b) if (typeof e === 'string' && !out.includes(e)) out.push(e);
  return out;
}

/** What the run-start heal must leave alone (#4031 A11): rows with an open
    merge suggestion, member pairs the user dismissed (`a < b`, as
    `recordNotSamePerson` stores them) and rows the run itself added. A degraded
    history read supplies no dismissals — it is "undetermined", so the heal runs
    on the other two refusals rather than refusing every group. */
export interface DedupeHealOpts {
  openSuggestions: ReadonlyArray<StoredSuggestion>;
  notSamePerson: ReadonlyArray<NotSamePersonRecord>;
  skipIds: ReadonlySet<string>;
  /** The suggestions could not be read: no group may be healed this run. */
  healDisabled?: boolean;
  /** #6889 - is there audio of this character? Absent: not known, so taken as yes. */
  hasAudio?: (id: string) => boolean;
  /** #6889 - is this row's gender one the user set? Then a `neutral` stays. Absent: not known. */
  userGender?: (row: CastRecord) => boolean;
}
const NO_HEAL_OPTS: DedupeHealOpts = { openSuggestions: [], notSamePerson: [], skipIds: new Set() };

/** True when two members of the group share a dismissal record (the set holds
    both orders of every record). */
function groupHasDismissal(group: ReadonlyArray<CastRecord>, dismissed: ReadonlySet<string>): boolean {
  for (const x of group) {
    for (const y of group) {
      if (x !== y && dismissed.has(`${x.id}\u0000${y.id}`)) return true;
    }
  }
  return false;
}

/** #7033 - what the row holds of a voice, and its engine and persona. Without the fields that are
    empty, and without a `voiceId` that is the row's own id, which is no voice (`hasPickedVoice`). */
function voiceChoice(c: CastRecord): { voice: Record<string, unknown>; other: Record<string, unknown> } {
  const held = (fields: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined && v !== null && v !== ''));
  const link = withCharacterId(c.matchedFrom, c.id) as { bookId?: unknown; characterId?: unknown } | null | undefined;
  const old = c.overrideTtsVoice as { engine: string; name: string } | null | undefined;
  return {
    voice: held({
      link: typeof link?.bookId === 'string' ? [link.bookId, link.characterId] : link,
      voiceId: c.voiceId === c.id ? undefined : c.voiceId,
      voiceUuid: c.voiceUuid,
      ...(old ? { [old.engine]: { name: old.name } } : {}),
      ...(c.overrideTtsVoices as object | null | undefined),
    }),
    other: held({ ttsEngine: c.ttsEngine, voiceStyle: c.voiceStyle }),
  };
}

/** #7033 - two rows with different voices, engines or personas. What only one of them holds is no
    difference, but two voices that have nothing in common are. */
function voicesDiffer(a: CastRecord, b: CastRecord): boolean {
  const [x, y] = [voiceChoice(a), voiceChoice(b)];
  const shared = (p: object, q: object): string[] => Object.keys(p).filter((k) => k in q);
  if (shared(x.voice, y.voice).some((k) => !isDeepStrictEqual(x.voice[k], y.voice[k]))) return true;
  if (shared(x.other, y.other).some((k) => x.other[k] !== y.other[k])) return true;
  const both = Object.keys(x.voice).length > 0 && Object.keys(y.voice).length > 0;
  return both && shared(x.voice, y.voice).length === 0;
}

/** #7033 - the rows that may be joined. One part, the whole group, unless the voices of two rows
    differ; then only rows that hold exactly the same are together. */
function partsByVoice<T extends CastRecord>(group: ReadonlyArray<T>): T[][] {
  if (!group.some((a) => group.some((b) => voicesDiffer(a, b)))) return [[...group]];
  const parts: T[][] = [];
  for (const c of group) {
    const part = parts.find((p) => isDeepStrictEqual(voiceChoice(p[0]), voiceChoice(c)));
    if (part) part.push(c);
    else parts.push([c]);
  }
  return parts;
}

/** Collapse same-normalised-name rows in a prior cast to one survivor each so
    the carryover merge cannot re-add a voiced duplicate. Narrator rows, notLinkedTo-separated pairs and groups holding both
    a male and a female row are never collapsed; the dropped rows' names/aliases fold onto the survivor (never the
    survivor's own name). Rows whose voices, engines or personas differ stay apart and come back as
    `questions` (#7033), unless the pair is answered; rows linked to different earlier entries are
    such rows (#6889). A voice only one row holds is kept: that row survives, or the survivor takes
    its series link and voice (`giveSeriesVoice`). The survivor takes a known gender over `neutral` when none of
    them has audio. Returns a new array (original order, survivor at the
    first member's slot) + a dropped-row log for the change-log + the id
    retirements this collapse performed (each dropped row's id, superseded by
    the survivor's id). Input is not mutated. */
export function dedupePriorCastByName<T extends CastRecord>(
  priorCast: ReadonlyArray<T>,
  currentBookId: string | undefined,
  opts: DedupeHealOpts = NO_HEAL_OPTS,
): {
  cast: T[];
  dropped: Array<{ id: string; name?: string; voiceState?: string }>;
  retirements: Retirement[];
  questions: StoredSuggestion[];
} {
  if (priorCast.length < 2 || opts.healDisabled)
    return { cast: [...priorCast], dropped: [], retirements: [], questions: [] };

  const nameKeyOf = (c: CastRecord): string =>
    typeof c.name === 'string' ? normaliseNameKey(c.name) : '';
  const isNarrator = (c: CastRecord): boolean => NARRATOR_CHARACTER_IDS.includes(c.id);

  const groups = new Map<string, T[]>();
  for (const c of priorCast) {
    const key = nameKeyOf(c);
    if (!key || isNarrator(c)) continue;
    const g = groups.get(key);
    if (g) g.push(c);
    else groups.set(key, [c]);
  }

  const dropped: Array<{ id: string; name?: string; voiceState?: string }> = [];
  const retirements: Retirement[] = [];
  const questions: StoredSuggestion[] = [];
  /* Every row of a collapsed group -> its survivor. */
  const survivorOf = new Map<T, T>();

  // #4031 A11 — an open question about a row (to ANY other row, not only a
  // fellow group member) or a run-ledger row is not the heal's to settle.
  const suggested = new Set<string>();
  for (const s of opts.openSuggestions) {
    for (const id of [s.sourceId, s.targetId, s.a, s.b]) suggested.add(id);
  }
  // Either order: the store writes `a < b`, but a hand-edited or older record
  // must not silently stop protecting its pair.
  const dismissed = new Set(
    opts.notSamePerson.flatMap((r) => [`${r.a}\u0000${r.b}`, `${r.b}\u0000${r.a}`]),
  );

  const linesOf = (c: CastRecord): number => (typeof c.lines === 'number' ? c.lines : -1);
  /* The survivor order: the better voice, then more lines. */
  const outranks = (a: CastRecord, b: CastRecord): boolean => {
    const byVoice = priorVoiceRank(a) - priorVoiceRank(b);
    return byVoice > 0 || (byVoice === 0 && linesOf(a) > linesOf(b));
  };
  const collapsible: T[][] = [];
  for (const named of groups.values()) {
    if (named.length < 2 || groupHoldsBothGenders(named)) continue;
    const parts = partsByVoice(named);
    for (const [i, part] of parts.entries()) {
      for (const [x, y] of part.flatMap((c) => parts.slice(i + 1).flat().map((o) => [c, o] as const))) {
        const pair = [x, y];
        if (
          pair.some((c) => opts.skipIds.has(c.id)) ||
          groupHasNotLinkedEdge(pair, currentBookId) ||
          groupHasDismissal(pair, dismissed)
        )
          continue;
        /* An accepted merge keeps the target's voice, so the one with less of a voice is the source,
           also when a profile save made it `tuned`. */
        const later = voiceStrength(x) === voiceStrength(y) ? outranks(y, x) : voiceStrength(y) > voiceStrength(x);
        const [source, target] = later ? [x, y] : [y, x];
        questions.push({
          sourceId: source.id,
          targetId: target.id,
          ...pairKey(source.id, target.id),
          reason: `Same name «${String(target.name)}»`,
          origin: 'dedup',
        });
      }
    }
    if (
      groupHasNotLinkedEdge(named, currentBookId) ||
      named.some((c) => suggested.has(c.id) || opts.skipIds.has(c.id)) ||
      groupHasDismissal(named, dismissed)
    )
      continue;
    collapsible.push(...parts.filter((p) => p.length > 1));
  }

  for (const group of collapsible) {
    /* #7033 - never a row that holds less of the voice, also when it is `tuned` or has more lines. A
       row without any may stay when the voice came with a link: it takes both below. */
    const most = Math.max(...group.map(voiceStrength));
    const picked = group.some((c) => c.matchedFrom == null && hasPickedVoice(c));
    const stays = group.filter((c) => voiceStrength(c) === most || (voiceStrength(c) === 0 && !picked));
    let best = stays[0];
    for (const row of stays.slice(1)) {
      if (outranks(row, best)) best = row;
    }

    const survivorName =
      typeof best.name === 'string' ? best.name.trim().toLowerCase() : '';
    let aliases: string[] | undefined = Array.isArray(best.aliases)
      ? (best.aliases as string[])
      : undefined;
    // A dropped row's "not the same person" decisions ride onto the survivor:
    // the collapse is the owner's call, losing a user's decline is not (#3965).
    let notLinkedTo: unknown[] | undefined = Array.isArray(best.notLinkedTo)
      ? (best.notLinkedTo as unknown[])
      : undefined;
    // #3992: the decline markers ("not this voice") ride onto the survivor too.
    let declinedVoiceFrom = unionStrings(undefined, best.declinedVoiceFrom);
    let declinedVoiceUuids = unionStrings(undefined, best.declinedVoiceUuids);
    for (const row of group) {
      if (row === best) continue;
      // Fold the dropped row's alternate names in, but never the survivor's own
      // name (a same-name collapse would otherwise add "Антон" as an alias of Антон).
      const add = [
        ...(typeof row.name === 'string' && row.name.trim().toLowerCase() !== survivorName
          ? [row.name]
          : []),
        ...(Array.isArray(row.aliases) ? (row.aliases as string[]) : []),
      ];
      aliases = unionAliases(aliases, add);
      if (Array.isArray(row.notLinkedTo)) {
        notLinkedTo = unionKeepingUserMarks(notLinkedTo, row.notLinkedTo as unknown[]); // #4988
      }
      declinedVoiceFrom = unionStrings(declinedVoiceFrom, row.declinedVoiceFrom);
      declinedVoiceUuids = unionStrings(declinedVoiceUuids, row.declinedVoiceUuids);
      dropped.push({
        id: row.id,
        ...(typeof row.name === 'string' ? { name: row.name } : {}),
        ...(typeof row.voiceState === 'string' ? { voiceState: row.voiceState } : {}),
      });
      if (row.id !== best.id) retirements.push({ from: row.id, to: best.id });
    }
    /* #6889 - checked on the row as it was: the unions below also hold the marks of the row that
       gives the voice, which are not a refusal of it. */
    const survivor: CastRecord = { ...best };
    const linked = group
      .filter((c) => typeof (c.matchedFrom as { bookId?: unknown } | null | undefined)?.bookId === 'string')
      .sort((x, y) => voiceStrength(y) - voiceStrength(x) || priorVoiceRank(y) - priorVoiceRank(x));
    if (linked.length) giveSeriesVoice(survivor, linked[0], group.filter((c) => !linked.includes(c)));
    const known = group.find((c) => c.gender === 'male' || c.gender === 'female')?.gender;
    const takes = takesKnownGender(best, known, group.map((c) => c.id), opts.hasAudio ?? (() => true));
    if (takes && !opts.userGender?.(best)) survivor.gender = known;
    if (aliases) survivor.aliases = aliases;
    if (notLinkedTo) survivor.notLinkedTo = notLinkedTo;
    if (declinedVoiceFrom?.length) survivor.declinedVoiceFrom = declinedVoiceFrom;
    if (declinedVoiceUuids?.length) survivor.declinedVoiceUuids = declinedVoiceUuids;
    for (const row of group) survivorOf.set(row, survivor as T);
  }

  const cast = [...new Set(priorCast.map((c) => survivorOf.get(c) ?? c))];
  return { cast, dropped, retirements, questions };
}

/** #6889 - would the clean-up above ask about these two rows, or join them and lose a voice, an
    engine or a persona that only the dropped one holds (a voice only when the kept one refuses it)?
    On a row nobody edited (`untouched`) those fields are the analyzer's own, unless they came with a
    series link; an engine or a persona from there may give way to the user's.
    The clean-up prefers the row with more lines. That is the one with lines now, but next to an
    untouched row the clean-up waits, and by then it may be either. */
export function joinLosesVoice(
  rows: ReadonlyArray<CastRecord>,
  currentBookId: string | undefined,
  untouched: (id: string) => boolean,
): boolean {
  const withLines = rows.filter((r) => Number(r.lines) > 0);
  const chosen = rows.map((r) => {
    if (!untouched(r.id)) return r;
    const from = r.matchedFrom ? r : { id: r.id, name: r.name, gender: r.gender };
    return { ...from, ttsEngine: undefined, voiceStyle: undefined };
  });
  const link = (c: CastRecord): unknown => withCharacterId(c.matchedFrom, c.id);
  return (withLines.length === 1 && !rows.some((r) => untouched(r.id)) ? withLines : rows).some((lead) => {
    const { cast, retirements, questions } = dedupePriorCastByName(
      chosen.map((r) => ({ ...r, lines: r.id === lead.id ? 1 : 0 })),
      currentBookId,
    );
    if (!retirements.length) return questions.length > 0;
    const gone = chosen.find((r) => r.id === retirements[0].from) as CastRecord;
    const kept: CastRecord = cast[0];
    if (gone.matchedFrom && !sameSeriesEntry(link(gone), link(kept))) return true;
    const lost = (k: string): boolean => !isDeepStrictEqual(gone[k], kept[k]);
    return (
      ['voiceId', 'voiceUuid', 'overrideTtsVoices', 'overrideTtsVoice'].some((k) => hasPickedVoice({ id: gone.id, [k]: gone[k] }) && lost(k)) ||
      ['ttsEngine', 'voiceStyle'].some((k) => !!gone[k] && lost(k))
    );
  });
}
