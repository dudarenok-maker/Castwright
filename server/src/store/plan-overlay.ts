/* Plan application and the cast overlay for the single re-analysis matcher
   (#4031, plan 291). Pure: no I/O, no locks. It never compares names for
   identity - every decision comes from the `MatchPlan`; this module only
   applies it. */

import { createHash } from 'node:crypto';
import { NARRATOR_CHARACTER_IDS } from '../analyzer/narrator-identity.js';
import { normaliseNameKey } from '../util/safe-id.js';
import { isDefaultNarratorName } from '../tts/language-registry.js';
import {
  SERIES_VOICE_FIELDS,
  giveSeriesVoice,
  refusesLink,
  sameSeriesEntry,
  takeSeriesVoice,
  takesKnownGender,
  unionNotLinkedTo,
} from './cast-name-match.js';
import { joinLosesVoice } from './merge-analysis-cast.js';
import type {
  DedupConstraints,
  HistoryStatus,
  LedgerEntry,
  MatchDecision,
  MatchHistory,
  MatchPlan,
  NotLinkedEntry,
  PlannedRowInfo,
  PriorRow,
  RunAddedLedger,
} from './reanalysis-types.js';

/** Fields the analyzer owns; everything else on a cast row is user-owned. */
export const ANALYSIS_OWNED = ['lines', 'scenes', 'evidence', 'attributes', 'detectionSource'] as const;

type Rec = Record<string, unknown>;

const isNarratorId = (id: string): boolean => NARRATOR_CHARACTER_IDS.includes(id);
// `''` counts as absent: older writers persisted empty-string placeholders, and the spec
// says a joined row keeps "the prior value when present".
const isAbsent = (v: unknown): boolean => v === undefined || v === null || v === '';
const outputIdOf = (d: MatchDecision): string => (d.kind === 'join' ? d.priorId : d.id);

/** Sorted keys, recursively, so key order never changes the hash. */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') {
    const out: Rec = {};
    for (const k of Object.keys(v as Rec).sort()) {
      const x = (v as Rec)[k];
      if (x !== undefined) out[k] = canonical(x);
    }
    return out;
  }
  return v;
}

/** sha256 of the canonical JSON of a row's user-owned fields. */
export function userOwnedFingerprint(row: Record<string, unknown>): string {
  const owned: Rec = {};
  for (const [k, v] of Object.entries(row)) {
    if ((ANALYSIS_OWNED as readonly string[]).includes(k)) continue;
    owned[k] = v;
  }
  return createHash('sha256').update(JSON.stringify(canonical(owned))).digest('hex');
}

/** #6889 - `entry` made `added-once`; it keeps the gender the app wrote. */
export function addedOnce(entry: LedgerEntry | undefined): LedgerEntry {
  return entry?.gender === undefined ? { state: 'added-once' } : { state: 'added-once', gender: entry.gender };
}

/** #6889 - `entry` after the app itself wrote the row: a gender that write changed is recorded. */
export function withWrittenGender(entry: LedgerEntry, before: object | undefined, after: object): LedgerEntry {
  const was = (before as Rec | undefined)?.gender;
  const { gender } = after as Rec;
  return typeof gender === 'string' && gender !== was ? { ...entry, gender } : entry;
}

/** #6889 - the user changed the row's gender: it is not the one the app last wrote. */
export function genderCorrected(entry: LedgerEntry | undefined, row: object): boolean {
  const { gender } = row as Rec;
  return entry?.gender !== undefined && !isAbsent(gender) && gender !== entry.gender;
}

type CrossBookDecline = { bookId: string; characterId: string; origin?: 'inherited' | 'user' };

/** Cross-book entries only: a same-book entry (bare string, no `bookId`, or the
    current book) is a decision about THIS book's ids and must not ride onto a
    row that may be a different person. */
function crossBookOnly(
  entries: unknown[] | undefined,
  currentBookId: string | undefined,
): CrossBookDecline[] {
  const out: CrossBookDecline[] = [];
  for (const e of entries ?? []) {
    if (!e || typeof e !== 'object') continue;
    const { bookId, characterId, origin } = e as { bookId?: unknown; characterId?: unknown; origin?: unknown };
    if (typeof characterId !== 'string' || typeof bookId !== 'string') continue;
    if (bookId === currentBookId) continue;
    /* #4988 - the entry keeps its own origin. */
    out.push(
      origin === 'inherited' || origin === 'user' ? { bookId, characterId, origin } : { bookId, characterId },
    );
  }
  return out;
}

/** `base` plus the names it lacks, never the display name itself. */
function addAliases(display: unknown, base: unknown, names: unknown[]): string[] {
  const out: string[] = Array.isArray(base) ? (base as unknown[]).filter((x): x is string => typeof x === 'string') : [];
  for (const n of names) {
    if (typeof n !== 'string' || n === '' || n === display || out.includes(n)) continue;
    out.push(n);
  }
  return out;
}

/** #6853 — the same voice on both rows; in the JSON list `null` and absent are the same. */
function sameVoice(a: Rec, b: Rec): boolean {
  const of = (r: Rec) =>
    JSON.stringify(
      canonical(
        ['voiceId', 'voiceUuid', 'ttsEngine', 'voiceStyle', 'overrideTtsVoices'].map((k) => r[k]),
      ),
    );
  return of(a) === of(b);
}

/** Fold a second roster row that maps to the same output id into the first:
    lines add, scenes union, evidence concatenates, aliases union (its name
    included). A known gender replaces the first row's `neutral`, except on the narrator.
    Every other field keeps the first row's value. */
function collapseInto(base: Rec, other: Rec): Rec {
  const out: Rec = { ...base };
  if (takesKnownGender({ id: String(base.id), gender: base.gender }, other.gender, [String(base.id), String(other.id)], () => false)) out.gender = other.gender;
  if (typeof base.lines === 'number' && typeof other.lines === 'number') out.lines = base.lines + other.lines;
  if (Array.isArray(base.scenes) || Array.isArray(other.scenes)) {
    const seen = new Set<string>();
    const scenes: unknown[] = [];
    for (const s of [...((base.scenes as unknown[]) ?? []), ...((other.scenes as unknown[]) ?? [])]) {
      const k = JSON.stringify(s);
      if (seen.has(k)) continue;
      seen.add(k);
      scenes.push(s);
    }
    out.scenes = scenes;
  }
  if (Array.isArray(base.evidence) || Array.isArray(other.evidence)) {
    out.evidence = [...((base.evidence as unknown[]) ?? []), ...((other.evidence as unknown[]) ?? [])];
  }
  out.aliases = addAliases(base.name, base.aliases, [other.name, ...((other.aliases as unknown[]) ?? [])]);
  return out;
}

/** Decisions grouped by the id their row carries after `applyMatchPlan` (R29): the
    prior id of a join, the final id of a `new` row. The narrator is the one raw
    fallback - its row keeps `'narrator'` through Phase 1. */
function decisionsByOutput(plan: MatchPlan): Map<string, MatchDecision[]> {
  const out = new Map<string, MatchDecision[]>();
  for (const d of Object.values(plan.decisions)) {
    const key = isNarratorId(d.rawId) ? d.rawId : outputIdOf(d);
    const list = out.get(key);
    if (list) list.push(d);
    else out.set(key, [d]);
  }
  return out;
}

/** Every cross-book entry the `new` decisions inherited, unioned. */
function inheritedOf(ds: ReadonlyArray<MatchDecision>): NotLinkedEntry[] {
  let acc: unknown[] = [];
  for (const d of ds) if (d.kind === 'new') acc = unionNotLinkedTo(acc, d.inheritedDeclines);
  return acc as NotLinkedEntry[];
}

/** Apply the plan to the analyzer roster: each row takes its output id, rows that
    map to one output id collapse, and a joined row takes the prior id and display
    name with `aliases` = prior ∪ analyzer names. A `new` row gets no
    `notLinkedTo` from this step (the persist overlay records the cross-book
    declines on the added row). The narrator keeps its own id through Phase 1:
    its join is applied at persist, by `overlayPlanOntoCast`. */
export function applyMatchPlan<C extends { id: string; name: string; aliases?: string[] }>(
  roster: C[],
  plan: MatchPlan,
  prior: ReadonlyArray<PriorRow>,
): { characters: C[]; idMap: Record<string, string> } {
  const priorById = new Map(prior.map((p) => [p.id, p]));
  const characters: C[] = [];
  const at = new Map<string, number>();
  const idMap: Record<string, string> = {};
  for (const c of roster) {
    const d = plan.decisions[c.id];
    const row: Rec = { ...c };
    if (d && !isNarratorId(c.id)) {
      const oid = outputIdOf(d);
      if (oid !== c.id) idMap[c.id] = oid;
      row.id = oid;
      if (d.kind === 'join') {
        const p = priorById.get(oid);
        const display = typeof p?.name === 'string' ? p.name : c.name;
        row.name = display;
        row.aliases = addAliases(display, p?.aliases ?? [], [c.name, ...(c.aliases ?? [])]);
        // Identity links come from the prior row alone (R28), never the fresh row.
        delete row.matchedFrom;
        delete row.notLinkedTo;
        if (p?.matchedFrom !== undefined) row.matchedFrom = p.matchedFrom;
        if (p?.notLinkedTo !== undefined) row.notLinkedTo = p.notLinkedTo;
      }
    }
    const i = at.get(row.id as string);
    if (i === undefined) {
      at.set(row.id as string, characters.length);
      characters.push(row as unknown as C);
    } else {
      characters[i] = collapseInto(characters[i] as unknown as Rec, row) as unknown as C;
    }
  }
  return { characters, idMap };
}

/** Rewrite sentence speaker ids through the id map. */
export function remapSentenceIds<S extends { characterId: string }>(s: S[], idMap: Readonly<Record<string, string>>): S[] {
  return s.map((x) => (Object.hasOwn(idMap, x.characterId) ? { ...x, characterId: idMap[x.characterId] } : x));
}

/** Per roster row, what the plan says about it - the dedup's constraints. A `new`
    row's `declinedIds` are the ids X a same-book decline (a `notLinkedTo` edge on
    a prior row, or a `notSamePerson` record) pairs with its raw/output id or any
    of its candidates (item 1). The roster is the plan-applied one (R29): `planned`
    is keyed by output id, and decisions sharing an output id are unioned. */
export function planConstraintsFor(a: {
  roster: ReadonlyArray<{ id: string; matchedFrom?: unknown }>;
  plan: MatchPlan;
  prior: ReadonlyArray<PriorRow>;
  history: MatchHistory;
  currentBookId?: string;
}): DedupConstraints {
  const { roster, plan, prior, history, currentBookId } = a;
  const priorById = new Map(prior.map((p) => [p.id, p as Rec]));
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  const adj = new Map<string, Set<string>>();
  const link = (x: string, y: string): void => {
    if (x === y) return;
    for (const [p, q] of [[x, y], [y, x]] as const) {
      const set = adj.get(p) ?? new Set<string>();
      set.add(q);
      adj.set(p, set);
    }
  };
  for (const p of prior) {
    if (!Array.isArray(p.notLinkedTo)) continue;
    for (const e of p.notLinkedTo as unknown[]) {
      if (typeof e === 'string') link(p.id, e);
      else if (e && typeof e === 'object') {
        const { bookId, characterId } = e as { bookId?: unknown; characterId?: unknown };
        if (typeof characterId !== 'string') continue;
        if (typeof bookId === 'string' && bookId !== currentBookId) continue;
        link(p.id, characterId);
      }
    }
  }
  for (const rec of history.notSamePerson) link(rec.a, rec.b);

  const byOutput = decisionsByOutput(plan);
  const planned = new Map<string, PlannedRowInfo>();
  for (const row of roster) {
    const ds = byOutput.get(row.id);
    if (!ds) continue;
    const joined = ds.find((d) => d.kind === 'join');
    if (joined && joined.kind === 'join') {
      planned.set(row.id, { kind: 'join', priorId: joined.priorId });
      continue;
    }
    const news = ds.filter((d): d is Extract<MatchDecision, { kind: 'new' }> => d.kind === 'new');
    const candidates = [...new Set(news.flatMap((d) => d.suggest))];
    const declined = new Set<string>();
    for (const s of [...news.flatMap((d) => [d.rawId, d.id]), ...candidates]) {
      for (const x of adj.get(s) ?? []) if (x !== s) declined.add(x);
    }
    planned.set(row.id, {
      kind: 'new',
      minted: news.some((d) => d.minted),
      candidates,
      inheritedDeclines: inheritedOf(news),
      declinedIds: [...declined].sort(),
      matchedFrom: row.matchedFrom,
      declinedVoiceFrom: [...new Set(candidates.flatMap((c) => strings(priorById.get(c)?.declinedVoiceFrom)))],
      declinedVoiceUuids: [...new Set(candidates.flatMap((c) => strings(priorById.get(c)?.declinedVoiceUuids)))],
    });
  }
  return { planned, currentBookId };
}

/** Overlay the plan-applied roster onto the cast as re-read under the lock. Every
    `current` row is carried forward. A row the roster writes takes its user-owned
    fields from `current` (filled from the analyzer when absent) and its
    analysis-owned fields from the roster; aliases are unioned. The rule-11 ledger
    (invariant 6) records the fingerprint of the job's last write of each row it
    added. At persist the narrator is exempt from rule 13 (#4100): a narrator roster row
    whose target is gone always lands on a row (an existing narrator-id row, else a fresh one). */
export function overlayPlanOntoCast<C extends { id: string }>(input: {
  current: ReadonlyArray<PriorRow>;
  roster: ReadonlyArray<C>;
  plan: MatchPlan;
  resolve: (id: string) => string | null;
  historyStatus: HistoryStatus;
  ledger: RunAddedLedger;
  currentBookId?: string;
  mode: 'snapshot' | 'persist';
  /** ANOTHER job's ledger (the subset job's view of the main run's `addedRows`, R2).
      Its ids count as run rows for the identity/collision and "gone, never re-added"
      decisions, and #6853 reads its fingerprints; drops and fingerprint bookkeeping
      stay on `ledger` (the subset never deletes by `addedRows`, invariant 6). */
  otherLedger?: RunAddedLedger;
  /** #6889 - is there audio of this character (`readCharacterAudio`)? */
  hasAudio: (id: string) => boolean;
  /** #6889 - persist only: each analyzer row before the dedup, with the id of the row it was merged
      `into` (its own id when it was not). */
  analysed?: ReadonlyArray<{ id: string; name: string; into: string }>;
}): {
  characters: Array<C | PriorRow>;
  ledger: RunAddedLedger;
  deletedTargets: string[];
  droppedRunAdded: string[];
  unresolved: string[];
  collisions: string[];
  carriedForward: Array<{ id: string; name?: string }>;
} {
  const { current, roster, plan, resolve, historyStatus, currentBookId, mode } = input;
  const isRunRow = (id: string): boolean => !!input.ledger[id] || !!input.otherLedger?.[id];
  const ledger: RunAddedLedger = { ...input.ledger };
  /* #6853 - a row a run wrote and nobody has edited since: this job's, or another job's. */
  const untouchedRow = (r: PriorRow): boolean => {
    const entry = input.ledger[r.id] ?? input.otherLedger?.[r.id];
    return entry?.state === 'run-owned' && userOwnedFingerprint(r as Rec) === entry.fp;
  };
  const currentById = new Map(current.map((r) => [r.id, r]));
  const deletedTargets: string[] = [];
  const unresolved: string[] = [];
  const collisions: string[] = [];
  const gone = (id: string): void => {
    const into = historyStatus === 'degraded' ? unresolved : deletedTargets;
    if (!into.includes(id)) into.push(id);
  };

  /* #4100: at persist a narrator roster row is never gone. It lands on the first
     narrator-id row of the re-read cast as an ordinary write, else it is added fresh
     (under the join's narrator priorId when there is one, else its own id). */
  const narratorLanding = (c: { id: string }, d: MatchDecision): { target: string; fresh: boolean } | null => {
    if (mode !== 'persist' || !isNarratorId(c.id)) return null;
    const existing = current.find((r) => isNarratorId(r.id));
    if (existing) return { target: existing.id, fresh: false };
    return { target: d.kind === 'join' && isNarratorId(d.priorId) ? d.priorId : c.id, fresh: true };
  };

  // Group the roster rows by the cast row they land on.
  const byOutput = decisionsByOutput(plan);
  /* `merged`: more than one analyzer row landed on this one. `into`: the roster rows that did. */
  const groups = new Map<
    string,
    { row: Rec; fresh: boolean; declines: NotLinkedEntry[]; merged: boolean; into: string[] }
  >();
  for (const c of roster) {
    const ds = byOutput.get(c.id);
    if (!ds) {
      if (mode === 'snapshot') continue;
      // Persist plans any row created since Phase 0b first (spec persist step 2), so an
      // undecided row here is a caller bug; writing it would risk re-creating a retired id.
      throw new Error(`overlayPlanOntoCast: persist roster row "${c.id}" has no plan decision`);
    }
    const d = ds.find((x) => x.kind === 'join') ?? ds[0];
    let target: string;
    let fresh = false;
    if (d.kind === 'join') {
      const t = resolve(d.priorId);
      if (t === null || !currentById.has(t)) {
        const landing = narratorLanding(c, d);
        if (!landing) {
          gone(d.priorId);
          continue;
        }
        ({ target, fresh } = landing);
      } else target = t;
    } else if (currentById.has(c.id)) {
      if (!isRunRow(c.id)) {
        if (!collisions.includes(c.id)) collisions.push(c.id);
        continue;
      }
      target = c.id;
    } else if (isRunRow(c.id)) {
      // Added by this run, since gone: merged away resolves to its survivor,
      // otherwise it stays gone and is never re-added. A run-owned entry becomes
      // added-once so clearing the ledger can never let a later run re-add it.
      const t = resolve(c.id);
      if (t === null || t === c.id || !currentById.has(t)) {
        const landing = narratorLanding(c, d);
        if (!landing) {
          if (ledger[c.id]?.state === 'run-owned') ledger[c.id] = addedOnce(ledger[c.id]);
          gone(c.id);
          continue;
        }
        ({ target, fresh } = landing);
      } else target = t;
    } else {
      target = c.id;
      fresh = true;
    }
    const prev = groups.get(target);
    const row = { ...(c as unknown as Rec) };
    const declines = inheritedOf(ds);
    if (prev) {
      groups.set(target, {
        ...prev,
        row: collapseInto(prev.row, row),
        declines: unionNotLinkedTo(prev.declines, declines) as NotLinkedEntry[],
        merged: true,
        into: [...prev.into, c.id],
      });
    } else groups.set(target, { row, fresh, declines, merged: ds.length > 1, into: [c.id] });
  }

  const written = new Map<string, Rec>();
  const added: Rec[] = [];
  for (const [target, { row, fresh, declines, merged, into }] of groups) {
    if (fresh) {
      /* #4031 (Task 24, N1) - a row the overlay adds is never written without counts:
         a snapshot's roster leaves a reused decision's lines/scenes unset (the row is
         normally on disk with its own), and when it is not, this is its first write. */
      const out: Rec = { ...row, id: target, lines: row.lines ?? 0, scenes: row.scenes ?? 0 };
      /* #4988 - the cross-book entries copied from the candidates' declines are
         stamped inherited, so a plan-origin dismissal may take exactly those back.
         An entry the row already carries is not a copy: it keeps its own origin. */
      const nl = unionNotLinkedTo(
        crossBookOnly(out.notLinkedTo as unknown[] | undefined, currentBookId),
        crossBookOnly(declines, currentBookId).map((e) => ({ ...e, origin: 'inherited' as const })),
      );
      if (nl.length > 0) out.notLinkedTo = nl;
      else delete out.notLinkedTo;
      added.push(out);
      ledger[target] = withWrittenGender({ state: 'run-owned', fp: userOwnedFingerprint(out) }, undefined, out);
      continue;
    }
    const cur = currentById.get(target) as Rec;
    const entry = ledger[target];
    if (entry?.state === 'run-owned' && userOwnedFingerprint(cur) !== entry.fp) {
      ledger[target] = addedOnce(entry);
    }
    const untouched = untouchedRow(cur as PriorRow) && !NARRATOR_CHARACTER_IDS.includes(target);
    const out: Rec = { ...cur };
    for (const k of ANALYSIS_OWNED) if (k in row) out[k] = row[k];
    /* #6610 - the run's Qwen slot is not filled in over a map without one (a My voice
       deleted meanwhile), and the uuid that went with the slot stays off with it. */
    const qwenOf = (r: Rec) => (r.overrideTtsVoices as { qwen?: unknown } | null | undefined)?.qwen;
    const slotOff = !!qwenOf(row) && !!cur.overrideTtsVoices && !qwenOf(cur);
    /* #6889 - the analyzer rows merged into this one, the rows on disk of its name, and those of
       them that are among the merged ones. */
    const members = (input.analysed ?? []).filter((x) => into.includes(x.into));
    const nameKey = normaliseNameKey(cur.name as string);
    const isNamesake = (r: { id: string; name?: unknown }) => normaliseNameKey(r.name as string) === nameKey;
    const namesakes = current.filter(isNamesake);
    const sameName = namesakes.filter((r) => members.some((x) => x.id === r.id));
    /* #6853 - a series link and its voice move together. A row this run or the main run added
       without them takes them from the namesake merged into it, while that row still holds the same
       link and voice on disk ("Don't reuse" or a voice change there is respected). The user's other
       edits do not stop it (#6889: an engine, a lock or a persona stays beside the voice, but only
       next to a linked row of one name; next to another name it does stop it); a picked
       voice, or a refusal of that earlier entry, does. A
       merged row that does not end up with the link takes none of its voice fields either: they may
       be the namesake's. */
    const linked = typeof (row.matchedFrom as { bookId?: unknown } | null | undefined)?.bookId === 'string';
    const donor = (r: PriorRow) =>
      sameSeriesEntry(r.matchedFrom, row.matchedFrom) &&
      (untouchedRow(r) || sameVoice(r as Rec, row));
    if (linked && isRunRow(target) && !NARRATOR_CHARACTER_IDS.includes(target) && current.some(donor)) {
      /* An untouched row's voice fields are the analyzer's own, not a choice of the user's. */
      if (!untouched) {
        const holds = !!(cur.ttsEngine || cur.voiceStyle) || cur.voiceState === 'locked';
        if (!holds || sameName.some(donor)) giveSeriesVoice(out, row);
      } else if (out.matchedFrom == null && !refusesLink(cur, row)) takeSeriesVoice(out, row);
    }
    const otherLink = merged && linked && !sameSeriesEntry(out.matchedFrom, row.matchedFrom);
    for (const [k, v] of Object.entries(row)) {
      if (otherLink && (SERIES_VOICE_FIELDS as readonly string[]).includes(k)) continue;
      if (k === 'id' || k === 'name' || k === 'aliases' || k === 'notLinkedTo' || k === 'matchedFrom') continue;
      /* Plan 317: the mark says what its link lent, so it is not filled in without the link. */
      if (k === 'linkedVoice') continue;
      if (k === 'voiceUuid' && slotOff) continue;
      if ((ANALYSIS_OWNED as readonly string[]).includes(k)) continue;
      if (isAbsent(out[k]) && !isAbsent(v)) out[k] = v;
    }
    /* #6853 - on an untouched run row, the merged entry's known gender replaces the `neutral` the
       snapshot wrote before the dedup merged the namesake into it. Never the narrator, never an
       established row, never one with audio (#6889). */
    const ids = [target, ...members.map((x) => x.id)];
    if (untouched && takesKnownGender({ id: target, gender: out.gender }, row.gender, ids, input.hasAudio)) {
      out.gender = row.gender;
    }
    /* #6889 - the user corrected the gender of one of the merged rows: the entry that has the lines
       takes it, and so does the other row when it stays on disk, so the next run start can join
       them. Only when the name has exactly two entries: with a third, two of them may be a man and
       a woman, and the correction does not say who is who. An analyzer row of that name that is not
       on disk counts too. Two different corrections are two people as well: nothing changes. And
       when that join would lose a voice, an engine or a persona, the rows stay as they are
       (`joinLosesVoice`). */
    const people = new Set([...namesakes, ...(input.analysed ?? []).filter(isNamesake)].map((x) => x.id));
    const other = people.size === 2 ? sameName.find((r) => r.id !== target) : undefined;
    const isCorrected = (r: PriorRow) => genderCorrected(input.ledger[r.id] ?? input.otherLedger?.[r.id], r);
    const corrected = new Set(sameName.filter(isCorrected).map((r) => r.gender));
    if (other && corrected.size === 1 && !isNarratorId(target) && !ids.some(input.hasAudio)) {
      const [gender] = corrected;
      const takes = other.gender !== gender && isRunRow(other.id) && !untouchedRow(other);
      const after = [{ ...out, gender }, takes ? { ...other, gender } : other] as PriorRow[];
      const untouchedId = (id: string) => untouchedRow(currentById.get(id) as PriorRow);
      if (!joinLosesVoice(after, currentBookId, untouchedId)) {
        out.gender = gender;
        if (takes) {
          written.set(other.id, after[1] as Rec);
          if (ledger[other.id]) ledger[other.id] = withWrittenGender(ledger[other.id], other, { gender });
        }
      }
    }
    /* R47: a code-seeded default narrator name ("Narrator", or any language's
       default) is analysis-owned, so the fresh, re-localised name wins; a name
       the user chose stays. */
    if (NARRATOR_CHARACTER_IDS.includes(target) && isDefaultNarratorName(cur.name as string) && typeof row.name === 'string') {
      out.name = row.name;
    }
    out.aliases = addAliases(out.name, cur.aliases, [row.name, ...((row.aliases as unknown[]) ?? [])]);
    written.set(target, out);
    if (ledger[target]) {
      const after = withWrittenGender(ledger[target], cur, out);
      ledger[target] = after.state === 'run-owned' ? { ...after, fp: userOwnedFingerprint(out) } : after;
    }
  }

  const characters: Array<C | PriorRow> = [];
  const droppedRunAdded: string[] = [];
  const carriedForward: Array<{ id: string; name?: string }> = [];
  for (const cur of current) {
    const w = written.get(cur.id);
    if (w) {
      characters.push(w as PriorRow);
      continue;
    }
    const entry: LedgerEntry | undefined = ledger[cur.id];
    if (mode === 'persist' && entry?.state === 'run-owned') {
      if (userOwnedFingerprint(cur) === entry.fp) {
        droppedRunAdded.push(cur.id);
        delete ledger[cur.id];
        continue;
      }
      ledger[cur.id] = addedOnce(entry);
    }
    characters.push(cur);
    carriedForward.push(typeof cur.name === 'string' ? { id: cur.id, name: cur.name } : { id: cur.id });
  }
  for (const a of added) characters.push(a as unknown as C);

  return { characters, ledger, deletedTargets, droppedRunAdded, unresolved, collisions, carriedForward };
}

/** Lines whose speaker was a deleted target go to the narrator (`narratorId`, the
    book's own narrator row - `'narrator'` unless the cast holds `char-narrator`),
    with the id they overwrote recorded in `priorCharacterId`. */
export function rerouteDeletedTargets<S extends { characterId: string; priorCharacterId?: string }>(
  s: S[],
  deleted: ReadonlySet<string>,
  narratorId = 'narrator',
): S[] {
  return s.map((x) =>
    deleted.has(x.characterId) ? { ...x, characterId: narratorId, priorCharacterId: x.characterId } : x,
  );
}

/** After a user merge of `sourceId` into `targetId`: every decision landing on the
    source takes the target's `new` decision (so the rows collapse onto it), or,
    when the target is a prior row, joins it with tier `merge`. */
export function retargetPlanForMerge(plan: MatchPlan, sourceId: string, targetId: string): MatchPlan {
  const targetNew = Object.values(plan.decisions).find((d) => d.kind === 'new' && d.id === targetId);
  const decisions: Record<string, MatchDecision> = {};
  for (const [k, d] of Object.entries(plan.decisions)) {
    if (outputIdOf(d) !== sourceId) {
      decisions[k] = d;
    } else if (targetNew && targetNew.kind === 'new') {
      decisions[k] = { ...targetNew, rawId: d.rawId };
    } else {
      decisions[k] = { kind: 'join', rawId: d.rawId, priorId: targetId, tier: 'merge' };
    }
  }
  return { ...plan, decisions };
}
