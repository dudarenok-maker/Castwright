/* Stage-1 (cast detection) large-chapter chunking (plan 219 follow-on / srv-40).

   Stage-1 sends a chapter's whole prose to the model to detect its speaking
   roster. Unlike stage-2 (which got a chunker in #528), stage-1 had none — so a
   very large chapter overflows the model's context window (`num_ctx`): the INPUT
   alone fills the window, leaving no room for output, and Ollama stops with
   `done_reason:'length'` after ~0 bytes (`AnalyzerTruncatedError`). A Cyrillic
   book made this acute — non-Latin text tokenises to far more tokens per
   character, and the book's chapters were unusually large (the 2026-06-16
   `Ночной дозор` report: every chapter truncated after 1–1231 bytes).

   This splits an over-budget chapter into paragraph-bounded sub-bodies, detects
   the roster on each, and UNIONs the per-chunk rosters. The union is INJECTED
   (`mergeRosters`, the route's `mergeRosterChapter`) so this module stays pure —
   no I/O, no model calls, no prompt building, mirroring stage2-chunk.ts.

   Each section is detected INDEPENDENTLY against the book-level running roster
   the caller supplies — the accumulated intra-chapter roster is deliberately NOT
   threaded into later sections. Threading it amplified a small-model failure on
   non-Latin text (2026-06-16): seeing a full name like "Антон Сергеевич
   Городецкий" in the section-N prompt, qwen3.5:4b copied the surname onto
   unrelated characters in section N+1 and folded distinct names together.
   Cross-CHAPTER id stability still comes from the caller's running roster.

   A chapter that already fits the budget runs exactly one call and returns its
   raw result — byte-identical to the pre-chunking behaviour for the overwhelming
   majority of chapters. */

import type { CharacterOutput } from '../handoff/schemas.js';
import { AnalyzerTruncatedError, TargetInputOverBudgetError, targetInputTooLargeOr } from './errors.js';
import { configValue } from '../config/resolver.js';
import { splitBodyIntoChunks, splitParagraphIntoSentences } from './stage2-chunk.js';
import { charsPerTokenForText, cloudBodyCharBudget, cloudBodyCharBudgetForCap, outputAwareBodyCharCap } from './token-budget.js';
import type { EngineCapacity } from './capacity.js';

/* Per-chunk INPUT char budget. Stage-1 output is small (a roster, not a
   per-sentence list), so the binding constraint is the input fitting num_ctx
   with room for the prompt scaffolding + the (small) output — not the output
   cap that bounds stage-2. Conservative default; tuned down for local engines
   from num_ctx. */
export const DEFAULT_STAGE1_CHUNK_CHAR_BUDGET = 24000;

/* Cloud stage-1 fixed per-request overhead, reserved in TOKEN space so the whole
   request (system instruction + inbox scaffold + running roster + body) clears
   the finite Gemma TPM guard (`RequestExceedsTpmError`, 16000/min) — NOT just
   the body. Stage-1 is the worst offender: the per-chapter cast-detection skill
   is the largest analyzer system instruction (~15.8 KB ≈ 5.4k tokens), and the
   inbox adds a ~1k-token Phase-0a preamble + the running-roster JSON on top. A
   0-reservation body (the prior behaviour) sized itself to the FULL 12k-token
   cap, so a dense Cyrillic chapter (~2.5 chars/token) estimated at ~18-20k
   tokens and tripped the guard — dropping the chapter, since RequestExceedsTpm
   is not an AnalyzerTruncatedError the adaptive re-split can catch. Reserving
   7000 tokens keeps the worst-case Cyrillic request (full body + scaffold) at
   ~13-14k estimated tokens, comfortably below 16000. The running roster is NOT
   covered by this fixed constant — its growing, whole-book size is reserved
   separately in char space in resolveStage1ChunkCharBudget (#1691). Measured
   in stage1-chunk.test.ts against the real prompt so a future skill growth
   re-trips the guard test. Token-space (not char-space) so it is script-correct:
   the reservation is the same token cost whether the body is Latin or Cyrillic;
   only the REMAINING budget is converted to chars at the body's own rate. */
export const STAGE1_CLOUD_RESERVED_TOKENS = 7000;

/* Derive a safe per-chunk char budget from the local model's context window.
   Reserve `localInputFraction` (default 0.7) of num_ctx for stage-1 INPUT and
   assume a pessimistic ~2 chars/token (Cyrillic and other non-Latin scripts
   tokenise far denser than English's ~4 — budgeting for the dense case keeps a
   non-Latin chapter from overflowing). Take the MIN with the configured
   default so this only ever LOWERS the budget. This helper is local-only —
   cloud sizing lives in the resolver below via cloudBodyCharBudget. A
   residual overflow is still caught by the adaptive re-split below. */
export function stage1ChunkBudgetForEngine(
  configured: number,
  numCtxTokens: number,
  engine: 'gemini' | 'local',
  localInputFraction = 0.7, // OPTIONAL: existing 3-arg callers/tests keep the prior 0.7 behavior
): number {
  if (engine !== 'local') return Number.MAX_SAFE_INTEGER; // helper unchanged; cloud sizing is in the resolver
  const numCtxDerived = Math.floor(numCtxTokens * localInputFraction * 2);
  return Math.max(2000, Math.min(configured, numCtxDerived));
}

/* Marginal char-space overhead the running roster adds to the stage-1 inbox.
   Must mirror buildStage1ChapterInbox's compact {id,name,role} render — the
   stage-1 regression lock (stage1-chunk.test.ts) measures the REAL inbox via
   buildStage1ChapterInbox, so a drift here re-trips the lock instead of silently
   dropping chapters again (#1691). */
function stage1RosterReservedChars(runningRoster: CharacterOutput[]): number {
  if (runningRoster.length === 0) return 0;
  return JSON.stringify(
    runningRoster.map((c) => ({ id: c.id, name: c.name, role: c.role })),
    null,
    2,
  ).length;
}

/* #5801 — floor for a clamped window's section; a window with less room than this is "too small". */
const STAGE1_CLAMPED_MIN_SECTION_CHARS = 2000;

/* Measured, not reserved: the stage-1 system instruction + inbox scaffold with an empty roster, no series prior and an
   empty body, NET of the estimator's flat +1000 safety margin (estimateInputTokens adds 1000 to every request; it is
   not answer room, and the answer reserve below is explicit rather than hiding in this figure). Measured at 5434
   (en), 5741 (ru) and 5760 (ja); long real book metadata adds ~40 more. stage1-chunk.shared-budget.test.ts
   re-measures it, so a skill that grows past this re-trips the lock. */
export const STAGE1_CLAMPED_FIXED_PROMPT_TOKENS = 5900;

/* Room kept for the model's answer on a clamped window, on top of the request. Measured, not assumed: the one
   recorded stage-1 reply, docs/testing/onbox-gemini-rerun-results/E112/gemma-stage1-ch2-raw-reply.json (gemma, one
   chapter, 6 characters with 2+ verbatim quotes each), is 4103 chars = ~1026 tokens; rounded up to 1100. That is ONE
   English reply from the cloud gemma-4-31b-it model, priced at the Latin rate: no real-tokenizer figure exists for
   the small local models (gemma2, phi3), so it is a measured floor, not a bound. The reply grows with the speakers a
   section holds, not with its body length, so #5625's 3x-of-body rule does not apply. A reply that still overruns
   ends as a truncation, which the stage-1 re-split catches.

   The estimator's flat +1000 "tokenisation surprises" margin is NOT kept as headroom any more: with the fixed prompt
   measured net of it (above) and this reserve explicit, it is spent as the answer reserve, so a clamped request has
   about est + 100 tokens of slack, not est + 500. */
export const STAGE1_CLAMPED_ANSWER_RESERVE_TOKENS = 1100;

/* #5860 — what the capped cloud path keeps for the validation retry. The limiter re-acquires the retry against the TPM
   with the first reply replayed as an assistant turn plus buildRetryMessage's correction (GEMINI_RETRY_POLICY, and OPENAI_RETRY_POLICY on a schema failure), so the
   retry costs the first request plus a reply (the measured E112 one above, STAGE1_CLAMPED_ANSWER_RESERVE_TOKENS) plus
   the correction. buildRetryMessage now caps that at RETRY_MESSAGE_MAX_ISSUES (3) issues of at most
   RETRY_MESSAGE_MAX_ISSUE_CHARS (240) chars plus a count line (#5881 pass 2, owner decision 2026-12-15), so it is a
   bound: measured with real zod issues, a capped 12-issue failure is 786 chars = ~197 tokens. The worst the cap
   allows, at each script's own rate: ASCII 234, Cyrillic keys 309 and CJK keys 428 tokens (three 240-char issues).
   Only the CJK figure is over 350, and it needs three unrecognized-key issues carrying ~200 CJK chars each: zod lists
   a missing field before a stray key and parseAndValidate strips a stray-keys-only failure, so no real reply is
   that shape. 350 covers every realistic one. It was 150,
   sized for ONE issue, while 12 issues measured ~625 tokens and dropped the chapter on the default Gemma path. */
export const STAGE1_CLOUD_RETRY_REPLAY_TOKENS = STAGE1_CLAMPED_ANSWER_RESERVE_TOKENS + 350;

/* Chars of section the served window leaves after the fixed prompt AND what the cast lists render, at the
   pessimistic 2 chars/token (can go negative: lists that fill the window). */
function clampedSectionRoomChars(contextTokens: number, listChars: number, fixedPromptTokens: number): number {
  return (contextTokens - fixedPromptTokens) * 2 - listChars;
}

/* Estimated tokens a rendered text adds at its own script's rate (the Latin keys and the names are one string). */
function textTokens(text: string): number {
  return text.length === 0 ? 0 : text.length / charsPerTokenForText(text);
}

function stage1RosterTokens(roster: CharacterOutput[]): number {
  if (roster.length === 0) return 0;
  return textTokens(
    JSON.stringify(
      roster.map((c) => ({ id: c.id, name: c.name, role: c.role })),
      null,
      2,
    ),
  );
}

/* A series-cast prior entry, as buildStage1ChapterInbox renders it (routes/analysis.ts SeriesPriorCharacter fits). */
export interface Stage1SeriesPriorEntry {
  id: string;
  name?: string;
  aliases?: string[];
  description?: string;
  fromBookTitles?: string[];
}

/* The "Known characters from prior books in this series" section, rendered here so the inbox and the sizing read ONE
   source (the section is empty for an empty prior). */
export function renderSeriesPriorBlock(seriesPrior: readonly Stage1SeriesPriorEntry[]): string {
  if (seriesPrior.length === 0) return '';
  const priorJson = JSON.stringify(
    seriesPrior.map((p) => ({
      id: p.id,
      name: p.name,
      aliases: p.aliases?.length ? p.aliases : undefined,
      description: p.description,
      fromBookTitles: p.fromBookTitles?.length ? p.fromBookTitles : undefined,
    })),
    null,
    2,
  );
  return `
## Known characters from prior books in this series

The user has already confirmed these characters in earlier books in this series. If a speaker in this chapter matches one of them by **name** or **alias** (case-insensitive, ignoring punctuation), reuse their \`id\` **verbatim** — do not invent a new id. Mis-attributing a series-regular as a fresh character creates duplicate voice profiles and breaks downstream voice-match scoring. New characters introduced in this book that are NOT in the list should still get fresh kebab-case ids.

\`\`\`json
${priorJson}
\`\`\`
`;
}

/* Where each running-roster character was first introduced, and where the chapter being analysed sits, so recency
   is "introduced by this chapter" and not "introduced latest in the whole book" (a Retry of chapter 5 of 60 must not
   fill its recent slots with chapter-60 newcomers). Indexes are positions in the book's chapter order. */
export interface Stage1Recency {
  introducedAt: ReadonlyMap<string, number>;
  chapterIndex: number;
}

export interface Stage1CastOptions<P extends Stage1SeriesPriorEntry = Stage1SeriesPriorEntry> {
  seriesPrior?: P[];
  recency?: Stage1Recency;
}

/* Characters introduced by the analysed chapter come first, latest first; those not yet introduced follow, nearest
   first. Without a chapter, the roster's own order stands: later introduction = more recent. */
function stage1RecencyOrder(roster: CharacterOutput[], recency?: Stage1Recency): CharacterOutput[] {
  const latestFirst = [...roster].reverse();
  if (!recency) return latestFirst;
  const met = (c: CharacterOutput) => (recency.introducedAt.get(c.id) ?? -1) <= recency.chapterIndex;
  return [...latestFirst.filter(met), ...roster.filter((c) => !met(c))];
}

/* Most frequent and most recent first, alternating so neither is starved. Frequency is how many distinct
   evidence quotes the running roster has accumulated for the character across chapters (mergeCharacterFields
   unions them per appearance; `lines` is only the first chapter's count, so it breaks ties); recency is above, and
   breaks the remaining ties too. */
function stage1RosterPriority(roster: CharacterOutput[], recency?: Stage1Recency): CharacterOutput[] {
  const byRecency = stage1RecencyOrder(roster, recency);
  const rank = new Map(byRecency.map((c, i) => [c, i] as const));
  const frequency = (c: CharacterOutput) => c.evidence?.length ?? 0;
  const byFrequency = [...roster].sort(
    (a, b) => frequency(b) - frequency(a) || (b.lines ?? 0) - (a.lines ?? 0) || rank.get(a)! - rank.get(b)!,
  );
  const ordered: CharacterOutput[] = [];
  const taken = new Set<CharacterOutput>();
  for (let i = 0; i < roster.length; i += 1) {
    for (const c of [byFrequency[i], byRecency[i]]) {
      if (!taken.has(c)) {
        taken.add(c);
        ordered.push(c);
      }
    }
  }
  return ordered;
}

/* Series entries carry no evidence count; the data supports "how many prior books the character was confirmed in"
   (fromBookTitles), so a series-regular outranks a one-book character, and ties keep the scan's own order. */
function stage1PriorPriority<P extends Stage1SeriesPriorEntry>(seriesPrior: P[]): P[] {
  const books = (p: P) => p.fromBookTitles?.length ?? 0;
  return seriesPrior
    .map((p, i) => [p, i] as const)
    .sort(([a, i], [b, j]) => books(b) - books(a) || i - j)
    .map(([p]) => p);
}

/* The densest a section of `windowChars` can be in `body`: the lowest chars/token over every window of that size,
   so a Latin chapter holding a Japanese passage is priced at the passage, not at the chapter's average. */
function densestCharsPerToken(body: string, windowChars: number): number {
  if (body.length <= windowChars) return charsPerTokenForText(body);
  const step = Math.max(1, Math.floor(windowChars / 8));
  let densest = Infinity;
  for (let at = 0; at + windowChars < body.length; at += step) {
    densest = Math.min(densest, charsPerTokenForText(body.slice(at, at + windowChars)));
  }
  return Math.min(densest, charsPerTokenForText(body.slice(body.length - windowChars)));
}

/* Tokens the minimum section can cost in `body`. */
function floorSectionTokens(body: string): number {
  return STAGE1_CLAMPED_MIN_SECTION_CHARS / densestCharsPerToken(body, STAGE1_CLAMPED_MIN_SECTION_CHARS);
}

/* #5801 (owner decisions 2026-12-13: trim to fit; the running roster and the series prior share ONE budget) — on a
   clamped (small) window, the part of each cast list the stage-1 request can carry: what fits after the fixed
   prompt, the minimum section (at the densest script in `body`) and the answer reserve. This book's characters
   come first (most frequent and most recent, see above), then series entries (most prior books first). Both lists
   keep their own order. #5860: the capped cloud path (a finite model TPM, Gemini or an endpoint's saved one) trims with the same ranking, against the
   TPM. An unclamped window, an unlimited TPM, or lists that already fit, come back as given. The routes send exactly
   this and the resolver sizes from it. */
export function trimStage1CastToFit<P extends Stage1SeriesPriorEntry = Stage1SeriesPriorEntry>(
  capacity: EngineCapacity | undefined,
  roster: CharacterOutput[],
  body = '',
  options: Stage1CastOptions<P> = {},
): { roster: CharacterOutput[]; seriesPrior: P[] } {
  const seriesPrior = options.seriesPrior ?? [];
  if (roster.length === 0 && seriesPrior.length === 0) return { roster, seriesPrior };
  if (capacity?.family === 'context' && capacity.clampedFromNative) {
    const budgetTokens =
      capacity.contextTokens - STAGE1_CLAMPED_ANSWER_RESERVE_TOKENS - STAGE1_CLAMPED_FIXED_PROMPT_TOKENS - floorSectionTokens(body);
    return fitStage1CastToBudget(roster, seriesPrior, budgetTokens, options.recency);
  }
  /* #5860 — the capped cloud path (and an endpoint with a saved finite TPM): the hard guard is the model's finite TPM (not the soft perRequestInputCap, which is
     12000 for every Gemini model and would trim the default flash-lite). The first attempt's guard counts no answer, but
     the validation retry replays it, so that replay is reserved (STAGE1_CLOUD_RETRY_REPLAY_TOKENS). */
  if (capacity?.tpmLimit !== undefined) {
    const budgetTokens = capacity.tpmLimit - STAGE1_CLOUD_RESERVED_TOKENS - STAGE1_CLOUD_RETRY_REPLAY_TOKENS - floorSectionTokens(body);
    return fitStage1CastToBudget(roster, seriesPrior, budgetTokens, options.recency);
  }
  return { roster, seriesPrior };
}

/* The ONE shared-budget ranking (#5801, #5860): the longest ranked prefix of roster-then-series-prior that costs at
   most `budgetTokens`, each list keeping its own order. Lists that already fit come back as the same arrays. */
function fitStage1CastToBudget<P extends Stage1SeriesPriorEntry>(
  roster: CharacterOutput[],
  seriesPrior: P[],
  budgetTokens: number,
  recency?: Stage1Recency,
): { roster: CharacterOutput[]; seriesPrior: P[] } {
  const rosterRanked = stage1RosterPriority(roster, recency);
  const priorRanked = stage1PriorPriority(seriesPrior);
  const costOf = (k: number) =>
    stage1RosterTokens(rosterRanked.slice(0, k)) + textTokens(renderSeriesPriorBlock(priorRanked.slice(0, Math.max(0, k - rosterRanked.length))));
  const total = rosterRanked.length + priorRanked.length;
  if (costOf(total) <= budgetTokens) return { roster, seriesPrior };
  let lo = 0;
  let hi = total;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (costOf(mid) <= budgetTokens) lo = mid;
    else hi = mid - 1;
  }
  const keptRoster = new Set(rosterRanked.slice(0, lo));
  const keptPrior = new Set(priorRanked.slice(0, Math.max(0, lo - rosterRanked.length)));
  return { roster: roster.filter((c) => keptRoster.has(c)), seriesPrior: seriesPrior.filter((p) => keptPrior.has(p)) };
}

/* #5801 — true when trimming drops characters from either list this clamped window can carry. */
export function stage1CastTrimmed<P extends Stage1SeriesPriorEntry = Stage1SeriesPriorEntry>(
  capacity: EngineCapacity | undefined,
  roster: CharacterOutput[],
  body = '',
  options: Stage1CastOptions<P> = {},
): boolean {
  const sent = trimStage1CastToFit(capacity, roster, body, options);
  return sent.roster.length < roster.length || sent.seriesPrior.length < (options.seriesPrior?.length ?? 0);
}

/* #5801 — true when the served (clamped) window cannot hold the pass's fixed prompt plus a useful (floor) section
   even with no cast lists at all (Ollama truncates the prompt, or, for stage 1, leaves the answer too little room). Stage 1 (no `fixedPromptTokens`) decides with the
   trim's own sum — fixed prompt + the floor section at the densest script in `body` + the answer reserve — so a
   Japanese chapter at 8192 is "too small" instead of being trimmed to nothing under a message that claims a fit. The
   other passes pass their own fixed prompt and keep the plain 2-chars/token room check. Shared by the log below and
   the route warning. */
export function stage1WindowTooSmallForPrompt(
  capacity: EngineCapacity | undefined,
  fixedPromptTokens?: number,
  body = '',
): boolean {
  return stage1WindowShortfall(capacity, fixedPromptTokens, body) !== null;
}

/* What the too-small check above found, or null when the window is big enough: the tokens its own sum needed and
   whether the INPUT (fixed prompt + minimum section) is what does not fit. When only the answer room is short, the
   prompt is not truncated: a cut-short answer ends as a truncation the stage-1 re-split catches. */
export function stage1WindowShortfall(
  capacity: EngineCapacity | undefined,
  fixedPromptTokens?: number,
  body = '',
): { neededTokens: number; promptTruncated: boolean } | null {
  if (capacity?.clampedFromNative !== true) return null;
  if (fixedPromptTokens === undefined) {
    const input = STAGE1_CLAMPED_FIXED_PROMPT_TOKENS + floorSectionTokens(body);
    const neededTokens = Math.ceil(input + STAGE1_CLAMPED_ANSWER_RESERVE_TOKENS);
    return neededTokens > capacity.contextTokens ? { neededTokens, promptTruncated: input > capacity.contextTokens } : null;
  }
  if (clampedSectionRoomChars(capacity.contextTokens, 0, fixedPromptTokens) >= STAGE1_CLAMPED_MIN_SECTION_CHARS) return null;
  return { neededTokens: fixedPromptTokens, promptTruncated: true };
}

const warnedTooSmall = new Set<string>();

/** Test-only. */
export function _resetStage1WindowWarningForTest(): void {
  warnedTooSmall.clear();
}

/* Once per model AND pass: the output-heavy passes size through the stage-1 resolver too, and must neither
   mislabel their warning nor use up stage 1's slot. */
function warnOnce(slot: string, message: string): void {
  if (warnedTooSmall.has(slot)) return;
  warnedTooSmall.add(slot);
  console.warn(message);
}

export interface Stage1BudgetOptions {
  /* The pass's fixed prompt, for the too-small check and its warning; stage 1's by default. */
  fixedPromptTokens?: number;
  /* Reserve room for the model's answer on a clamped window (stage 1's own call). The escalation and
     non-story calls keep the plain budget: their answer is a few tokens (#5625). Default true. */
  reserveOutput?: boolean;
  /* The series prior the request carries: it shares the running roster's budget (owner decision 2026-12-13). */
  seriesPrior?: Stage1SeriesPriorEntry[];
  /* Where the chapter being analysed sits among the roster's introductions (ranking only). */
  recency?: Stage1Recency;
}

/* #5881 — the per-request input cap the section is sized against. The retry reserve is taken out of the list budget
   by the trim, so the section must not spend it again: where a TPM is known the section sees at most that TPM less the
   reserve (a capacity whose cap IS its TPM, an endpoint with a saved one or Gemini at a lowered one, would otherwise
   grow the body into it). Unchanged wherever the cap is already below that (default gemma: 12000 < 14550). */
function stage1SectionCapTokens(capacity: EngineCapacity | undefined): number | undefined {
  const cap = capacity?.perRequestInputCap;
  if (capacity?.tpmLimit === undefined) return cap;
  const room = capacity.tpmLimit - STAGE1_CLOUD_RETRY_REPLAY_TOKENS;
  return cap === undefined ? room : Math.min(cap, room);
}

export function resolveStage1ChunkCharBudget(
  capacity: EngineCapacity | undefined,
  body?: string,
  runningRoster: CharacterOutput[] = [],
  /* Names the pass in the too-small warning; the output-heavy passes size through this resolver too. */
  pass = 'stage-1',
  options: Stage1BudgetOptions = {},
): number {
  if (capacity?.family !== 'context') {
    // Request-cap family (Gemini) — and an omitted capacity, exactly as an
    // omitted engine behaved before #3084: size the BODY to the per-request
    // token cap MINUS stage-1's fixed system-instruction + scaffold overhead
    // (reserved in token space so the full request — not just the body — stays
    // under the finite TPM guard), and MINUS the injected running-roster's own
    // char footprint (reserved in char space via the reservedChars param
    // cloudBodyCharBudget exposes).
    // #1691: the roster accumulates the whole book's cast, so a fixed-only
    // reservation hit a wall (~130 speaking cast — past it the total estimate
    // crossed 16000 & RequestExceedsTpmError dropped the chapter). Reserving
    // the roster's actual rendered size keeps the worst-case estimate under the
    // guard across the cast sizes a book realistically accumulates (cloudBody-
    // CharBudget's 2000-char floor is the practical ceiling — past ~290 all-
    // Cyrillic cast the roster's own tokens dominate). The series prior rides
    // every request on this branch too, so its rendered block comes off the
    // section the same way (#5801 pass 4). trimStage1CastToFit trims both lists
    // to the model's TPM first (#5860), and the section floors at 2000 chars.
    return cloudBodyCharBudget(
      body ?? '',
      stage1RosterReservedChars(runningRoster) + renderSeriesPriorBlock(options.seriesPrior ?? []).length,
      STAGE1_CLOUD_RESERVED_TOKENS,
      stage1SectionCapTokens(capacity),
    );
  }
  /* Only the cast lists this window can carry are sent (trimStage1CastToFit), so only those come off the section. */
  const trimmed = trimStage1CastToFit(capacity, runningRoster, body, { seriesPrior: options.seriesPrior, recency: options.recency });
  const sent = trimmed.roster;
  const listChars = stage1RosterReservedChars(sent) + renderSeriesPriorBlock(trimmed.seriesPrior).length;
  let contextBudget = stage1ChunkBudgetForEngine(
    configValue<number>('analyzer.stage1.chunkCharBudget'),
    capacity.contextTokens,
    'local',
    configValue<number>('analyzer.stage1.localInputFraction'),
  );
  /* #5801 (owner decision 2026-12-13: clamp to the served window) — on a clamped, short window the
     request is the section PLUS the fixed stage-1 prompt (skill + inbox scaffold, the same
     STAGE1_CLOUD_RESERVED_TOKENS reserved on the cloud path), so subtract that prompt before sizing the
     section, at the same pessimistic 2 chars/token. Only ever lowers the budget; an unclamped window
     is byte-identical. A window too small for the prompt keeps the 2000-char floor and warns once
     (owner follow-up: proceed with a warning, never refuse); the route surfaces the same predicate. */
  if (capacity.clampedFromNative) {
    const fixedPromptTokens = options.fixedPromptTokens ?? STAGE1_CLOUD_RESERVED_TOKENS;
    /* Input and output share num_ctx on a context-family window, so the section also leaves the output
       reserve (#5625's outputAwareBodyCharCap, as index.ts's withOutputReserve does), and the cast lists
       come off both. A window with no room left keeps the floor and warns. */
    const roomChars =
      options.reserveOutput === false
        ? clampedSectionRoomChars(capacity.contextTokens, listChars, fixedPromptTokens)
        : Math.min(
            clampedSectionRoomChars(capacity.contextTokens, listChars, fixedPromptTokens),
            (outputAwareBodyCharCap(capacity.contextTokens) ?? Number.MAX_SAFE_INTEGER) - listChars,
          );
    contextBudget = Math.min(contextBudget, Math.max(STAGE1_CLAMPED_MIN_SECTION_CHARS, Math.floor(roomChars)));
    const tag = capacity.clampedModel ?? 'unknown';
    const shortfall = stage1WindowShortfall(capacity, options.fixedPromptTokens, body);
    if (shortfall && options.fixedPromptTokens !== undefined) {
      warnOnce(
        `${tag}|${pass}|small`,
        `[ollama] model ${tag} serves a ${capacity.contextTokens}-token window, smaller than the ${pass} prompt (~${fixedPromptTokens} tokens); Ollama will truncate the prompt and analysis is likely to fail. Use a model with a larger context.`,
      );
    } else if (shortfall?.promptTruncated) {
      warnOnce(
        `${tag}|${pass}|small`,
        `[ollama] model ${tag} serves a ${capacity.contextTokens}-token window, smaller than the ${pass} prompt (~${shortfall.neededTokens} tokens: the fixed prompt, a minimum section and room for the answer); Ollama will truncate the prompt and analysis is likely to fail. Use a model with a larger context.`,
      );
    } else if (shortfall) {
      warnOnce(
        `${tag}|${pass}|small`,
        `[ollama] model ${tag} serves a ${capacity.contextTokens}-token window; the ${pass} prompt fits, but the window needs ~${shortfall.neededTokens} tokens (the fixed prompt, a minimum section and room for the answer), so the model's answer may be cut short and the section re-split. Use a model with a larger context.`,
      );
    } else if (sent.length < runningRoster.length || trimmed.seriesPrior.length < (options.seriesPrior?.length ?? 0)) {
      const prior = options.seriesPrior?.length ? ` and ${trimmed.seriesPrior.length} of the ${options.seriesPrior.length} series characters` : '';
      warnOnce(
        `${tag}|${pass}|trim`,
        `[ollama] model ${tag} serves a ${capacity.contextTokens}-token window; the ${pass} request carries ${sent.length} of the ${runningRoster.length} roster characters${prior} (this book's most frequent and most recent first, then the series') so it fits.`,
      );
    }
  }
  /* No per-request cap (the output-heavy chunker clears it to opt out, and a tpmLimit alone is not one): the section
     is not sized against the TPM. The retry reserve is stage 1's own call's, so a pass that is not it (the non-story
     guard, whose reply is one boolean: reserveOutput false) sizes against the plain cap (#5881 pass 3 C). Every
     capacity with a tpmLimit also carries a cap, so stage 1 loses nothing. */
  const cap = capacity.perRequestInputCap;
  if (cap === undefined) return contextBudget;
  const sectionCap = options.reserveOutput === false ? cap : stage1SectionCapTokens(capacity);
  return Math.min(contextBudget, cloudBodyCharBudgetForCap(sectionCap ?? cap, body ?? '', listChars, STAGE1_CLOUD_RESERVED_TOKENS));
}

export interface Stage1ChunkRunResult {
  characters: CharacterOutput[];
  /** How many chunks the chapter was split into (1 = single-call path). */
  chunkCount: number;
}

export interface Stage1ChunkRunOptions {
  /** The full chapter prose. */
  body: string;
  /** Per-chunk char budget (resolveStage1ChunkCharBudget()). */
  charBudget: number;
  /** Build + run the stage-1 detection call for a sub-body. Each section is
      detected independently against the caller's book-level running roster (the
      intra-chapter accumulation is intentionally NOT passed — see header). */
  callForBody: (subBody: string) => Promise<{ characters: CharacterOutput[] }>;
  /** Injected roster union (the route's `mergeRosterChapter`) — folds a chunk's
      characters into the accumulating Map. Keeps this module pure + testable. */
  mergeRosters: (running: Map<string, CharacterOutput>, chars: CharacterOutput[]) => void;
  /** Adaptive re-split recursion bound. Default 3. A fallback target's input refusal (TargetInputOverBudgetError) splits past it, down to a single unit. */
  maxSplitDepth?: number;
  /** Fired once per chunk before it runs (large-chapter progress). */
  onChunk?: (info: { index: number; total: number; chars: number }) => void;
}

/** Detect a chapter's roster, transparently chunking when the body is larger
    than `charBudget`. See the module header. */
export async function runStage1ChapterChunked(
  opts: Stage1ChunkRunOptions,
): Promise<Stage1ChunkRunResult> {
  const maxSplitDepth = opts.maxSplitDepth ?? 3;
  const roster = new Map<string, CharacterOutput>();

  /* Split an over-cap span for a retry: paragraph boundaries first (lossless),
     then — when the span is a single paragraph that won't divide — sentence
     boundaries. Mirrors stage2-chunk's splitSpanForRetry. */
  const splitSpanForRetry = (span: string): string[] => {
    const half = Math.max(1, Math.floor(span.length / 2));
    const byParagraph = splitBodyIntoChunks(span, half);
    if (byParagraph.length > 1) return byParagraph;
    return splitParagraphIntoSentences(span, half);
  };

  /* Detect one span, splitting it further if the model truncates on it. */
  const detectSpan = async (span: string, depth: number): Promise<void> => {
    try {
      const { characters } = await opts.callForBody(span);
      opts.mergeRosters(roster, characters);
    } catch (err) {
      /* A target-budget refusal keeps halving past the depth cap: a chunk sized for a larger primary can be
         several halvings over a small target's budget, and the span stops dividing on its own (#5625). */
      if (err instanceof AnalyzerTruncatedError && (depth < maxSplitDepth || err instanceof TargetInputOverBudgetError)) {
        const sub = splitSpanForRetry(span);
        if (sub.length > 1) {
          for (const s of sub) await detectSpan(s, depth + 1);
          return;
        }
      }
      throw targetInputTooLargeOr(err);
    }
  };

  const chunks = splitBodyIntoChunks(opts.body, opts.charBudget);

  if (chunks.length <= 1) {
    /* Common case: chapter fits the char budget → one call, raw result
       (byte-identical to the pre-chunking behaviour). If that single call
       truncates anyway (a dense chapter under a smaller-than-assumed window),
       fall back to the adaptive split instead of failing the chapter. A body
       that's a single un-splittable paragraph still surfaces the truncation. */
    try {
      const { characters } = await opts.callForBody(opts.body);
      return { characters, chunkCount: 1 };
    } catch (err) {
      if (!(err instanceof AnalyzerTruncatedError)) throw err;
      const forced = splitSpanForRetry(opts.body);
      if (forced.length <= 1) throw targetInputTooLargeOr(err);
      for (let i = 0; i < forced.length; i += 1) {
        opts.onChunk?.({ index: i, total: forced.length, chars: forced[i].length });
        await detectSpan(forced[i], 1);
      }
      return { characters: Array.from(roster.values()), chunkCount: forced.length };
    }
  }

  for (let i = 0; i < chunks.length; i += 1) {
    opts.onChunk?.({ index: i, total: chunks.length, chars: chunks[i].length });
    await detectSpan(chunks[i], 0);
  }
  return { characters: Array.from(roster.values()), chunkCount: chunks.length };
}
