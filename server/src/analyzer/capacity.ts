/* #3084 wave 2 — EngineCapacity: the per-model sizing descriptor the chunk-
   budget resolvers take instead of an engine name (spec §6). It carries
   TODAY's formula family so budgets stay byte-identical
   (capacity-pinning.test.ts):
     context    — Ollama: analyzer.stage{1,2}.localInputFraction × contextTokens
                  at 2 chars/token, no reservation (stage1-chunk.ts,
                  stage2-chunk.ts).
     requestCap — Gemini: cloudBodyCharBudget at perRequestInputCap, with the
                  existing token/char reservations (token-budget.ts).
                  perRequestInputCap = min(analyzer.gemini.maxInputTokensPerRequest,
                  model TPM) (#3084 wave 2b).
   Ollama's contextTokens is num_ctx AS SENT: the configured ceiling clamped down to the model's
   native context from /api/show when one is cached (#5801, servedNumCtx), else the configured
   value. Gemini's context/output limits come from the cached model
   list (catalog/gemini-catalog.ts); endpoints (context family + optional cap)
   arrive in wave 3. Must not import ollama.ts: ollama.ts's settings provider will
   import this module in a later wave. */
import { configValue } from '../config/resolver.js';
import { getCachedGeminiModelInfo } from './catalog/gemini-catalog.js';
import { getCachedUserSettings } from '../workspace/user-settings.js';
import type { AnalyzerEndpoint } from '../workspace/analyzer-endpoints.js';
import { resolveLimits } from './rate-limit.js';
import { resolveMaxInputTokensPerRequest } from './token-budget.js';
import { endpointModelId, parseEndpointModelId, type AnalysisEngine } from './model-id.js';
import { AnalyzerEndpointMissingError } from './errors.js';
import { getEndpointServedLimits } from './catalog/endpoint-served-limits.js';
import { servedNumCtx, warmOllamaNativeContext } from './ollama-native-context.js';
import { getResolvedOllamaUrl } from '../config/ollama-resolved.js';
import { payloadOutputCap, resolveExtraParamsSetting } from './runner/extra-params.js';

export interface EngineCapacity {
  family: 'context' | 'requestCap';
  contextTokens: number;
  /** The model's own output-token limit when known; null = unlimited/unknown (Ollama). */
  maxOutputTokens: number | null;
  /** Request-cap family: the per-request input-token cap budgets are sized to. */
  perRequestInputCap?: number;
  /** The model's finite per-minute token limit, set on the request-cap family and on an endpoint with a saved finite
      TPM (absent when unlimited); the capped-cloud stage-1 cast trim budgets against it (#5860). */
  tpmLimit?: number;
  /** #5801 — set only when the served-window clamp lowered contextTokens below the configured num_ctx
      (a short-context Ollama tag). Stage-1 sizing then reserves the fixed prompt (stage1-chunk.ts). */
  clampedFromNative?: true;
  /** The Ollama tag the clamp applied to; present exactly when clampedFromNative is (for the log line). */
  clampedModel?: string;
}

/** Gemini's output cap when the model's limit is unknown (spec §7: "8192 when
    the listing is unavailable"). */
export const GEMINI_FALLBACK_MAX_OUTPUT_TOKENS = 8192;

export const TODAY_LOCAL_CAPACITY = (
  numCtx: number = configValue<number>('analyzer.ollama.numCtx'),
): EngineCapacity => ({ family: 'context', contextTokens: numCtx, maxOutputTokens: null });

function resolveEndpointCapacity(sel: { model: string; endpoint?: AnalyzerEndpoint }): EngineCapacity {
  const parsed = parseEndpointModelId(sel.model);
  const endpointId = parsed?.endpointId ?? sel.endpoint?.id ?? sel.model;
  const endpoint = sel.endpoint ?? getCachedUserSettings().analyzerEndpoints.find((e) => e.id === endpointId);
  if (!endpoint) throw new AnalyzerEndpointMissingError(endpointId, 'settings');
  const model = parsed?.model ?? sel.model;
  const tpm = resolveLimits(endpointModelId(endpoint.id, model)).tpm;
  const caps = [endpoint.maxInputTokensPerRequest, Number.isFinite(tpm) ? tpm : undefined].filter(
    (n): n is number => typeof n === 'number',
  );
  /* P15: served limits warmed by this endpoint's transport, keyed by its current base URL. */
  const served = getEndpointServedLimits(endpoint.baseUrl, model)?.maxOutputTokens;
  const manual = endpoint.maxOutputTokens > 0 ? endpoint.maxOutputTokens : undefined;
  const maxOutputTokens =
    manual !== undefined ? (served !== undefined ? Math.min(manual, served) : manual) : (served ?? null);
  return {
    family: 'context',
    contextTokens: endpoint.contextTokens,
    maxOutputTokens,
    ...(caps.length > 0 ? { perRequestInputCap: Math.min(...caps) } : {}),
    ...(Number.isFinite(tpm) ? { tpmLimit: tpm } : {}),
  };
}

function resolveEngineCapacity(sel: { engine: AnalysisEngine; model: string; endpoint?: AnalyzerEndpoint }): EngineCapacity {
  if (sel.engine === 'openai') return resolveEndpointCapacity(sel);
  if (sel.engine === 'local') {
    const configured = configValue<number>('analyzer.ollama.numCtx');
    const served = servedNumCtx(sel.model, configured);
    const capacity = TODAY_LOCAL_CAPACITY(served);
    return served < configured ? { ...capacity, clampedFromNative: true, clampedModel: sel.model } : capacity;
  }
  const cap = resolveMaxInputTokensPerRequest();
  const tpm = resolveLimits(sel.model).tpm;
  const listed = getCachedGeminiModelInfo(sel.model);
  return {
    family: 'requestCap',
    contextTokens: listed?.inputTokenLimit ?? cap,
    maxOutputTokens: listed?.outputTokenLimit ?? GEMINI_FALLBACK_MAX_OUTPUT_TOKENS,
    /* #3084 wave 2b (spec §6) — size the request to the smaller of the registry
       cap and the model's per-minute token limit, so one request never exceeds
       a TPM an operator lowered (env GEMINI_TPM_<SLUG> or a saved analyzerRateLimitsByModel
       tpm). tpm is Infinity for "unlimited", which leaves the cap. */
    perRequestInputCap: Math.min(cap, tpm),
    ...(Number.isFinite(tpm) ? { tpmLimit: tpm } : {}),
  };
}

/** P19 — a custom payload that sets or removes the output cap is the cap the Test action's probe cap size
    against. The catalog's `outputTokens` does not read this: it stays the model's listed
    maximum (analyzer-catalog.ts, 5b-D15). An endpoint request's own cap is openAIRequestSettings', which
    applies the same rule through requestMaxOutputTokens. No payload → W2/W3c's value. */
export function resolveCapacity(sel: { engine: AnalysisEngine; model: string; endpoint?: AnalyzerEndpoint }): EngineCapacity {
  /* Runs first, so a missing endpoint throws AnalyzerEndpointMissingError exactly as before. */
  const capacity = resolveEngineCapacity(sel);
  /* The endpoint is found exactly as resolveEndpointCapacity finds it (`sel.endpoint`, else the parsed id, else
     `sel.model`), and the settings file is read only when the payload lives there. */
  const payload =
    sel.engine === 'openai'
      ? (sel.endpoint ??
          getCachedUserSettings().analyzerEndpoints.find((e) => e.id === (parseEndpointModelId(sel.model)?.endpointId ?? sel.model)))
          ?.extraParams
      : resolveExtraParamsSetting(getCachedUserSettings(), { engine: sel.engine });
  const cap = payloadOutputCap(sel.engine === 'local' ? 'ollama' : sel.engine, payload);
  return cap === undefined ? capacity : { ...capacity, maxOutputTokens: cap };
}

/** #5801 — learn the served context of a local model BEFORE its first section is sized. resolveCapacity stays
    synchronous; the routes await this ahead of each sizing site. A no-op for every non-local engine; never rejects. */
export async function warmCapacityFor(sel: { engine: AnalysisEngine; model: string }, signal?: AbortSignal): Promise<void> {
  if (sel.engine !== 'local') return;
  await warmOllamaNativeContext(getResolvedOllamaUrl(), sel.model, { signal });
}

/** The maxOutputTokens a Gemini request sends (spec §7). 0 (the default) is
    Auto: the model's listed outputTokenLimit, else 8192. An explicit value keeps
    its meaning, clamped to the listed limit when known. Synchronous — the
    transport's prepare() warms the catalog before the runner reads settings. */
export function resolveGeminiMaxOutputTokens(model: string): number {
  const limit = getCachedGeminiModelInfo(model)?.outputTokenLimit;
  const configured = configValue<number>('analyzer.gemini.maxOutputTokens');
  if (configured === 0) return limit ?? GEMINI_FALLBACK_MAX_OUTPUT_TOKENS;
  return limit !== undefined ? Math.min(configured, limit) : configured;
}
