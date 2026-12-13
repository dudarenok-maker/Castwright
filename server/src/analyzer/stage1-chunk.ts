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

/* Measured, not reserved: the stage-1 system instruction + inbox scaffold with an empty roster and an empty
   body estimates at 6434 (en), 6741 (ru) and 6760 (ja) tokens (estimateInputTokens over the real skill).
   stage1-chunk.test.ts re-measures it, so a skill that grows past this re-trips the lock. */
export const STAGE1_CLAMPED_FIXED_PROMPT_TOKENS = 6800;

/* Room kept for the model's answer (a roster reply) on a clamped window, on top of the request. */
export const STAGE1_CLAMPED_ANSWER_RESERVE_TOKENS = 500;

/* Chars of section the served window leaves after the fixed prompt AND the running roster, at the
   pessimistic 2 chars/token (can go negative: a roster that fills the window). */
function clampedSectionRoomChars(contextTokens: number, runningRoster: CharacterOutput[], fixedPromptTokens: number): number {
  return (contextTokens - fixedPromptTokens) * 2 - stage1RosterReservedChars(runningRoster);
}

/* Estimated tokens the roster adds at its own script's rate (the Latin keys and the names are one string). */
function stage1RosterTokens(roster: CharacterOutput[]): number {
  if (roster.length === 0) return 0;
  const json = JSON.stringify(
    roster.map((c) => ({ id: c.id, name: c.name, role: c.role })),
    null,
    2,
  );
  return json.length / charsPerTokenForText(json);
}

/* Most frequent and most recent first, alternating so neither is starved. Frequency is how many distinct
   evidence quotes the running roster has accumulated for the character across chapters (mergeCharacterFields
   unions them per appearance; `lines` is only the first chapter's count, so it breaks ties); recency is the
   roster's own order, which is the order characters were first introduced in the book (the roster does not
   track a last-seen chapter, so a later introduction stands in for "recent"). */
function stage1RosterPriority(roster: CharacterOutput[]): CharacterOutput[] {
  const position = new Map(roster.map((c, i) => [c, i] as const));
  const frequency = (c: CharacterOutput) => c.evidence?.length ?? 0;
  const byFrequency = [...roster].sort(
    (a, b) => frequency(b) - frequency(a) || (b.lines ?? 0) - (a.lines ?? 0) || position.get(b)! - position.get(a)!,
  );
  const byRecency = [...roster].reverse();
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

/* #5801 (owner decision 2026-12-13: trim the running roster to fit) — on a clamped (small) window, the part of
   the running roster the stage-1 request can carry: what fits after the fixed prompt, the minimum section and
   the answer reserve. The most frequent and most recent characters stay, in the roster's own order; an
   unclamped window, or a roster that already fits, comes back as given. `body` supplies the script the
   minimum section is priced at. The route sends exactly this roster and the resolver sizes from it. */
export function trimStage1RosterToFit(
  capacity: EngineCapacity | undefined,
  roster: CharacterOutput[],
  body = '',
): CharacterOutput[] {
  if (capacity?.family !== 'context' || !capacity.clampedFromNative || roster.length === 0) return roster;
  const sectionTokens = STAGE1_CLAMPED_MIN_SECTION_CHARS / charsPerTokenForText(body);
  const budgetTokens = capacity.contextTokens - STAGE1_CLAMPED_ANSWER_RESERVE_TOKENS - STAGE1_CLAMPED_FIXED_PROMPT_TOKENS - sectionTokens;
  if (stage1RosterTokens(roster) <= budgetTokens) return roster;
  const ranked = stage1RosterPriority(roster);
  let lo = 0;
  let hi = ranked.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (stage1RosterTokens(ranked.slice(0, mid)) <= budgetTokens) lo = mid;
    else hi = mid - 1;
  }
  const kept = new Set(ranked.slice(0, lo));
  return roster.filter((c) => kept.has(c));
}

/* #5801 — true when trimming drops characters from the roster this clamped window can carry. */
export function stage1RosterTrimmed(capacity: EngineCapacity | undefined, roster: CharacterOutput[], body = ''): boolean {
  return trimStage1RosterToFit(capacity, roster, body).length < roster.length;
}

/* #5801 — true when the served (clamped) window cannot hold the pass's fixed prompt plus a useful (floor)
   section even with no roster at all: Ollama will truncate the prompt. `fixedPromptTokens` is the pass's own
   (stage 1's by default). Shared by the log below and the route warning. */
export function stage1WindowTooSmallForPrompt(
  capacity: EngineCapacity | undefined,
  fixedPromptTokens = STAGE1_CLOUD_RESERVED_TOKENS,
): boolean {
  return capacity?.clampedFromNative === true && clampedSectionRoomChars(capacity.contextTokens, [], fixedPromptTokens) < STAGE1_CLAMPED_MIN_SECTION_CHARS;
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
    // Cyrillic cast the roster's own tokens dominate).
    return cloudBodyCharBudget(
      body ?? '',
      stage1RosterReservedChars(runningRoster),
      STAGE1_CLOUD_RESERVED_TOKENS,
      capacity?.perRequestInputCap,
    );
  }
  /* Only the roster this window can carry is sent (trimStage1RosterToFit), so only that comes off the section. */
  const sent = trimStage1RosterToFit(capacity, runningRoster, body);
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
       reserve (#5625's outputAwareBodyCharCap, as index.ts's withOutputReserve does), and the roster
       comes off both. A window with no room left keeps the floor and warns. */
    const rosterChars = stage1RosterReservedChars(sent);
    const roomChars =
      options.reserveOutput === false
        ? clampedSectionRoomChars(capacity.contextTokens, sent, fixedPromptTokens)
        : Math.min(
            clampedSectionRoomChars(capacity.contextTokens, sent, fixedPromptTokens),
            (outputAwareBodyCharCap(capacity.contextTokens) ?? Number.MAX_SAFE_INTEGER) - rosterChars,
          );
    contextBudget = Math.min(contextBudget, Math.max(STAGE1_CLAMPED_MIN_SECTION_CHARS, Math.floor(roomChars)));
    const tag = capacity.clampedModel ?? 'unknown';
    if (stage1WindowTooSmallForPrompt(capacity, fixedPromptTokens)) {
      warnOnce(
        `${tag}|${pass}|small`,
        `[ollama] model ${tag} serves a ${capacity.contextTokens}-token window, smaller than the ${pass} prompt (~${fixedPromptTokens} tokens); Ollama will truncate the prompt and analysis is likely to fail. Use a model with a larger context.`,
      );
    } else if (sent.length < runningRoster.length) {
      warnOnce(
        `${tag}|${pass}|trim`,
        `[ollama] model ${tag} serves a ${capacity.contextTokens}-token window; the ${pass} request carries ${sent.length} of the ${runningRoster.length} roster characters (the most frequent and most recent) so it fits.`,
      );
    }
  }
  if (capacity.perRequestInputCap === undefined) return contextBudget;
  return Math.min(
    contextBudget,
    cloudBodyCharBudgetForCap(capacity.perRequestInputCap, body ?? '', stage1RosterReservedChars(sent), STAGE1_CLOUD_RESERVED_TOKENS),
  );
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
