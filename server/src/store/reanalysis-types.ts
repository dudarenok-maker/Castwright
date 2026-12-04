/* Shared types for the single re-analysis matcher (#4031, plan 291).
   Type-only and import-free by design: `cast-id-history.ts` must stay free to
   import these without a cycle, so nothing here may import from it. */

/* #4988 — who made a cross-book decline. Absent (or a legacy entry predating
   the field) counts as user-made and is kept by a plan-origin dismissal: only
   the plan overlay writes `origin: 'inherited'`, on the cross-book entries it
   copies onto a re-minted row, and a plan-origin dismissal removes exactly
   those. cast-not-linked-to's route clears it again when the user re-asserts
   the pair, upgrading the entry back to user-made. */
export type NotLinkedEntry = string | { bookId?: string; characterId: string; origin?: 'inherited' };
export type SupersededKind = 'user' | 'heal' | 'analyzer';
export type HistoryStatus = 'ok' | 'absent' | 'degraded';
export interface FreshRow {
  id: string;
  name: string;
  aliases?: string[];
}
export type PriorRow = { id: string } & Record<string, unknown>;
/** A same-book "not the same person" record. `a` < `b`. */
export interface NotSamePersonRecord {
  a: string;
  b: string;
  at: string;
}
export interface MatchHistory {
  status: HistoryStatus;
  supersededBy: Readonly<Record<string, string>>;
  supersededByKind: Readonly<Record<string, SupersededKind>>;
  displaced: Readonly<Record<string, string>>;
  notSamePerson: ReadonlyArray<NotSamePersonRecord>;
}
export interface StoredSuggestion {
  sourceId: string;
  targetId: string;
  a: string;
  b: string;
  reason: string;
  origin: 'plan' | 'dedup';
  newRow?: string;
  candidate?: string;
}
export type JoinTier = 'id' | 'history' | 'name' | 'surname' | 'narrator' | 'open-question' | 'merge';
export type MatchDecision =
  | { kind: 'join'; rawId: string; priorId: string; tier: JoinTier }
  | {
      kind: 'new';
      rawId: string;
      id: string;
      minted: boolean;
      suggest: string[];
      inheritedDeclines: NotLinkedEntry[];
    };
export interface MatchPlan {
  version: 1;
  runToken: string;
  decisions: Record<string, MatchDecision>;
}
export interface MatchInput {
  fresh: ReadonlyArray<FreshRow>;
  prior: ReadonlyArray<PriorRow>;
  history: MatchHistory;
  openSuggestions: ReadonlyArray<StoredSuggestion>;
  reservedIds: ReadonlySet<string>;
  runToken: string;
  currentBookId?: string;
}
/** Rule-11 ledger. `fp` = fingerprint of the job's LAST write of the row; disk ≠ fp before a write → `added-once` (sticky). */
/* `by: 'subset'` (R35b, #4031): a run-owned entry a subset job wrote. Absent = a main run's.
   It is not part of any fingerprint (those hash rows, not entries). */
export type LedgerEntry = { state: 'run-owned'; fp: string; by?: 'subset' } | { state: 'added-once' };
export type RunAddedLedger = Record<string, LedgerEntry>;
export type PlannedRowInfo =
  | { kind: 'join'; priorId: string }
  | {
      kind: 'new';
      minted: boolean;
      candidates: readonly string[];
      inheritedDeclines: readonly NotLinkedEntry[];
      declinedIds: readonly string[];
      matchedFrom?: unknown;
    };
export interface DedupConstraints {
  planned: ReadonlyMap<string, PlannedRowInfo>;
  currentBookId?: string;
}
