/* Script-aware token budgeting shared by the estimator (gemini.ts) and the
   cloud chunk sizers (stage1/2-chunk, chapter-chunker). The 429 that motivated
   this carries no promptTokenCount, so the ratio is a bounded approximation, not
   a measurement — size conservatively; the rate-limiter fail-fast guard backstops. */
import { configValue } from '../config/resolver.js';
import { countCjkChars } from '../util/cjk.js';

export const LATIN_CHARS_PER_TOKEN = 4;
export const CYRILLIC_CHARS_PER_TOKEN = 2.5;
export const HAN_KANA_CHARS_PER_TOKEN = 1.2;

export function countCyrillic(s: string): number {
  const m = s.match(/[Ѐ-ӿ]/g);
  return m ? m.length : 0;
}

/** Interpolated chars-per-token for `text` from its Cyrillic / CJK fraction. */
export function charsPerTokenForText(text: string): number {
  const chars = text.length;
  if (chars === 0) return LATIN_CHARS_PER_TOKEN;
  const cyr = countCyrillic(text) / chars;
  const han = countCjkChars(text) / chars;
  return (
    LATIN_CHARS_PER_TOKEN -
    cyr * (LATIN_CHARS_PER_TOKEN - CYRILLIC_CHARS_PER_TOKEN) -
    han * (LATIN_CHARS_PER_TOKEN - HAN_KANA_CHARS_PER_TOKEN)
  );
}

export function resolveMaxInputTokensPerRequest(): number {
  return configValue<number>('analyzer.gemini.maxInputTokensPerRequest');
}

/** Char budget for a cloud request body sized to the per-request token cap,
    minus fixed per-call overhead (roster/context/system). 2000-char floor.

    Two ways to reserve overhead:
    - `reservedTokens` — TOKEN-space: subtracted from the cap BEFORE it is
      converted to chars, so the reservation is script-correct (the remaining
      token budget is expanded at the BODY's own chars/token rate). Use this for
      a fixed, script-agnostic overhead like a large system instruction, whose
      token cost is the same whatever script the body is in.
    - `reservedChars` — CHAR-space: subtracted AFTER the char conversion. A
      cruder approximation (it can't be right across scripts — see the header),
      kept for the existing roster-length callers (script review / output-heavy
      passes) that already pass a char count.

    `capTokens` — the per-request input-token cap (EngineCapacity.perRequestInputCap);
    defaults to analyzer.gemini.maxInputTokensPerRequest. */
export function cloudBodyCharBudget(
  body: string,
  reservedChars = 0,
  reservedTokens = 0,
  capTokens: number = resolveMaxInputTokensPerRequest(),
): number {
  const availableTokens = Math.max(0, capTokens - reservedTokens);
  const perRequestChars = Math.floor(availableTokens * charsPerTokenForText(body));
  return Math.max(2000, perRequestChars - reservedChars);
}

/** cloudBodyCharBudget at an explicit per-request token cap (#3084: an endpoint's
    perRequestInputCap). Same formula, same 2000-char floor. */
export function cloudBodyCharBudgetForCap(capTokens: number, body: string, reservedChars = 0, reservedTokens = 0): number {
  return cloudBodyCharBudget(body, reservedChars, reservedTokens, capTokens);
}

// #5625 — output-aware body cap for a small fallback target. The fallback guard
// only compares a chunk BODY with the pass's chunk budget; nothing reserves room
// for the model's output or the fixed system prompt, so on a small context
// window (A117: 16384) an output-heavy pass fills the window and ends
// `done_reason: length`. This sizes the body so prompt + body + output fits.

/** Targets with a context window at or above this get no output-aware cap (exclusive ceiling). */
export const SMALL_TARGET_CONTEXT_CEILING_TOKENS = 32768;
/** Output-to-body token ratio for the output-heavy passes: the owner's 3x decision on #5625. */
export const OUTPUT_TO_BODY_TOKEN_RATIO = 3;
/** Fixed system-prompt/scaffold token allowance: A117 measured about 3.9k of a stage-2 prompt's 6.2k tokens. */
export const OUTPUT_AWARE_FIXED_PROMPT_TOKENS = 4000;
/** Minimum body chars: matches the stage-2 floor of 1000 in `stage2ChunkBudgetForEngine`. */
export const OUTPUT_AWARE_MIN_BODY_CHARS = 1000;

/** Body char cap that leaves room for the fixed prompt and a `OUTPUT_TO_BODY_TOKEN_RATIO`x
    output, on the repo's pessimistic 2 chars/token convention:
    `floor((contextTokens - fixedPrompt) / (1 + ratio) * 2)`, floored at 1000.
    Returns `undefined` (no cap) when `contextTokens >= SMALL_TARGET_CONTEXT_CEILING_TOKENS`.
    A non-finite or non-positive `contextTokens` returns the minimum. */
export function outputAwareBodyCharCap(contextTokens: number): number | undefined {
  if (!Number.isFinite(contextTokens) || contextTokens <= 0) return OUTPUT_AWARE_MIN_BODY_CHARS;
  if (contextTokens >= SMALL_TARGET_CONTEXT_CEILING_TOKENS) return undefined;
  return Math.max(
    OUTPUT_AWARE_MIN_BODY_CHARS,
    Math.floor(((contextTokens - OUTPUT_AWARE_FIXED_PROMPT_TOKENS) / (1 + OUTPUT_TO_BODY_TOKEN_RATIO)) * 2),
  );
}
