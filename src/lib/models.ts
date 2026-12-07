/* Frontend-facing list of analysis models. Each entry's `engine` tag tells
   the server which dispatch path to take when the id is sent as a per-
   request `model` override (Ollama tags always contain `:`, Gemini ids
   never do — see selectAnalyzer in server/src/analyzer/index.ts).

   The user picks from these in three places:
     - upload screen "Analysis model" dropdown
     - re-parse modal "Analyse with"
     - analysing view's per-run override
   The Model Manager's "Defaults for new books → Analysis model" picker also
   reads this list. */

import { engineForModelId, type AnalysisEngine } from './model-id';
export { engineForModelId, type AnalysisEngine };

export interface ModelOption {
  id: string;
  label: string;
  hint?: string;
  engine: AnalysisEngine;
}

export const MODEL_OPTIONS: ModelOption[] = [
  /* --- Local (Ollama) — small → large, default first ----------------- */
  {
    id: 'qwen3.5:4b',
    label: 'Qwen3.5 4B (local)',
    hint: 'Recommended default — ~3 GB VRAM, stays resident across the analysis loop',
    engine: 'local',
  },
  {
    id: 'qwen3.5:9b',
    label: 'Qwen3.5 9B (local)',
    hint: '~6.6 GB VRAM, stronger on edge cases; unloads between chapters',
    engine: 'local',
  },
  {
    id: 'llama3.1:8b',
    label: 'Llama 3.1 8B (local)',
    hint: '~5 GB VRAM, stays resident across the analysis loop; stronger than the 4B on dialogue-dense edge cases',
    engine: 'local',
  },
  /* --- Gemini API (direct or fallback) — sorted by free-tier headroom,
        most-comfortable first. Hints carry the live RPM/TPM/RPD limits
        pulled from aistudio.google.com/app/rate-limit on 2026-05-16 so
        the picker sets the user's expectation BEFORE they pick a model
        and watch it stall mid-run. The new server-side limiter blocks
        proactively rather than letting these limits surface as 429s,
        but the daily caps below still bound the total work each model
        can do in a session. ----------------------------------------- */
  {
    id: 'gemma-4-31b-it',
    label: 'Gemma 4 31B',
    hint: '30 RPM, 16K TPM, 14,400/day — best fit for long-chapter books',
    engine: 'gemini',
  },
  {
    id: 'gemma-4-26b-a4b-it',
    label: 'Gemma 4 26B',
    hint: '30 RPM, 16K TPM, 14,400/day — lighter Gemma variant',
    engine: 'gemini',
  },
  {
    id: 'gemini-3.5-flash-lite',
    label: 'Gemini 3.5 Flash Lite',
    hint: '15 RPM, 250K TPM, 500/day — newest lite, comfortably parses a novel',
    engine: 'gemini',
  },
  {
    id: 'gemini-3.1-flash-lite',
    label: 'Gemini 3.1 Flash Lite',
    hint: '15 RPM, 250K TPM, 500/day — fastest Gemini, comfortably parses a novel',
    engine: 'gemini',
  },
  {
    id: 'gemini-3.6-flash',
    label: 'Gemini 3.6 Flash',
    hint: '5 RPM, 250K TPM, 20/day — newest & strongest Flash, but only enough for a short book',
    engine: 'gemini',
  },
  {
    id: 'gemini-3.5-flash',
    label: 'Gemini 3.5 Flash',
    hint: '5 RPM, 250K TPM, 20/day — only enough for a short book',
    engine: 'gemini',
  },
  {
    id: 'gemini-3-flash-preview',
    label: 'Gemini 3 Flash',
    hint: '5 RPM, 250K TPM, 20/day — only enough for a short book',
    engine: 'gemini',
  },
  {
    id: 'gemini-2.5-flash',
    label: 'Gemini 2.5 Flash',
    hint: '5 RPM, 250K TPM, 20/day — only enough for a short book',
    engine: 'gemini',
  },
];

import { FALLBACK_ANALYSIS_MODEL } from './account-defaults';
import { modelLabel } from './model-label';
import type { AnalyzerCatalog, AnalyzerCatalogGroup } from './types';

/* Frontend's view of the "no settings hydrated yet" model. Single source
   of truth lives in src/lib/account-defaults.ts. */
export const DEFAULT_MODEL = FALLBACK_ANALYSIS_MODEL;

type AnalysisModelSettings = {
  defaultAnalysisModel?: string | null;
  automaticAnalysisModel?: string;
};

/** #5127 — the saved default in effect: the chosen model, else what the server
    says "not chosen" resolves to, else the fallback. For labels and warnings;
    never sent on a request. `||`, so an empty string counts as absent. */
export function effectiveAnalysisModel(account: AnalysisModelSettings | undefined): string {
  return account?.defaultAnalysisModel || account?.automaticAnalysisModel || FALLBACK_ANALYSIS_MODEL;
}

/** #5127 — the model a run will most likely use. For chips, run-path pickers and
    the residency gate; never sent on a request. */
export function displayRunModel(
  selectedModel: string | null | undefined,
  account: AnalysisModelSettings | undefined,
): string {
  return selectedModel || effectiveAnalysisModel(account);
}

/** #5127 — the text of a picker's "not chosen" option, or null when the engine
    offers none (a custom endpoint has no default). The automatic model is named
    only for the saved engine: the server reported it for that one. */
export function automaticOptionLabel(
  engine: AnalysisEngine,
  account: { analysisEngine: AnalysisEngine; automaticAnalysisModel?: string },
  catalog: AnalyzerCatalog | null | undefined,
): string | null {
  if (engine === 'openai') return null;
  if (!account.automaticAnalysisModel || engine !== account.analysisEngine) return 'Automatic';
  return `Automatic (${modelLabel(account.automaticAnalysisModel, catalog)})`;
}

/** The local subset of a run's effective model ids — the ones that actually hit
    Ollama. The analysing view warms / checks residency on THESE, never on the
    server's configured default (`/health.modelResident` keys off the default,
    which is wrong for a per-run override or per-phase pick). */
export function localRunModelIds(effectiveModelIds: readonly string[]): string[] {
  return effectiveModelIds.filter((id) => engineForModelId(id) === 'local');
}

const norm = (t: string) => (t.includes(':') ? t : `${t}:latest`);

/** True when `id` is resident in the given Ollama `/api/ps` name list, tolerating
    Ollama's tag canonicalisation (bare-name ⇄ `:latest`, family-root prefix) —
    mirrors the server-side match in `server/src/routes/ollama-health.ts`. An
    endpoint id (#3084) is never an Ollama model, so it is never resident. The
    guard is `=== 'openai'`, not `!== 'local'`: a colonless Ollama tag is valid. */
export function isOllamaModelResident(id: string, resident: readonly string[]): boolean {
  if (engineForModelId(id) === 'openai') return false;
  const target = norm(id);
  const root = id.split(':')[0];
  return resident.some(
    (r) => norm(r) === target || (r.split(':')[0] === root && r.startsWith(`${root}:`)),
  );
}

/** Whether EVERY local model the run will execute on is resident in VRAM. Empty
    local set (a pure-cloud run) → false here; callers gate that separately with
    the engine check (a cloud run is "ready" regardless of Ollama). */
export function runModelsAllResident(
  effectiveModelIds: readonly string[],
  resident: readonly string[],
): boolean {
  const locals = localRunModelIds(effectiveModelIds);
  return locals.length > 0 && locals.every((id) => isOllamaModelResident(id, resident));
}

/** Build the local-analyzer-picker options from the live Ollama tag list —
    INSTALLED-ONLY. Each installed tag gets its curated label/hint when one
    matches (so `qwen3.5:4b` reads "Qwen3.5 4B (local)"); an installed tag with
    no curated entry becomes a bare option (so a custom local model still shows
    as-is). A curated entry that is NOT installed is deliberately omitted — the
    dropdown only lists models you can actually run. (Curated-but-not-pulled
    models are still offered for install in the Model Manager's pull list, which
    reads the server `pullable` allowlist, not this catalog.)

    The picker is never blank: the Gemini group always renders alongside this
    one (see buildModelOptionGroups). Replaces the older curated-∪-live union;
    the change is intentional — see plan 221 invariant 1. */
export function buildLocalModelOptions(
  liveTags: Array<{ name: string; size?: number }>,
  curated: ModelOption[] = MODEL_OPTIONS.filter((m) => m.engine === 'local'),
): ModelOption[] {
  const curatedByTag = new Map(curated.map((m) => [norm(m.id), m]));
  const out: ModelOption[] = [];
  const seen = new Set<string>();
  for (const tag of liveTags) {
    const key = norm(tag.name);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(curatedByTag.get(key) ?? { id: tag.name, label: tag.name, engine: 'local' });
  }
  return out;
}

/** Grouped form for <optgroup>-rendering pickers. Gemini is the curated static
    catalog; the local group is whatever was merged from live tags. Keeps the
    optgroup labels in one place so the upload / re-parse / analysing pickers
    stay in sync. Local Ollama is the default analyzer engine now; the Gemini
    group still renders first as the curated static catalog (the pre-selected
    model — a local id — is driven by the saved default, not group order). */
export function buildModelOptionGroups(localOptions: ModelOption[]): ModelOptionGroup[] {
  return [
    { id: 'gemini', kind: 'gemini', engine: 'gemini', label: 'Gemini API (cloud)', status: 'ok', models: MODEL_OPTIONS.filter((m) => m.engine === 'gemini') },
    { id: 'ollama', kind: 'ollama', engine: 'local', label: 'Local Ollama (default, on-device)', status: 'ok', models: localOptions },
  ];
}

/** Back-compat static export: groups built from the CURATED local entries only
    (no live tags). Existing importers without store access keep working; the
    dynamic pickers (later task) call buildModelOptionGroups(live) instead. */
export const MODEL_OPTION_GROUPS = buildModelOptionGroups(
  MODEL_OPTIONS.filter((m) => m.engine === 'local'),
);

/** #5127 — true when any group lists `id`. A native select whose value matches no
    option shows its first one, so the run-path selects add the missing model. */
export function optionsIncludeModel(groups: readonly ModelOptionGroup[], id: string): boolean {
  return groups.some((g) => g.models.some((m) => m.id === id));
}

export interface ModelOptionGroup {
  id: string;
  kind: AnalyzerCatalogGroup['kind'];
  engine: ModelOption['engine'];
  label: string;
  status: AnalyzerCatalogGroup['status'];
  error?: string;
  models: ModelOption[];
}

/** Picker/editor groups from the live catalog (#3084). Gemini: curated entries first
    (curated labels + hints), then live-only models; a `fallback` group (no key, or a
    failed listing) shows the curated list. Ollama: installed-only (plan 221 invariant 1) —
    an `error` group is empty. Endpoint groups only when `includeEndpoints`. */
export function buildCatalogOptionGroups(
  catalog: AnalyzerCatalog | null,
  opts: { includeEndpoints: boolean },
  curated: ModelOption[] = MODEL_OPTIONS,
): ModelOptionGroup[] {
  const curatedGemini = curated.filter((m) => m.engine === 'gemini');
  const geminiGroup = catalog?.groups.find((g) => g.kind === 'gemini');
  const liveGemini = geminiGroup?.status === 'ok' ? geminiGroup.models : [];
  const gemini: ModelOptionGroup = {
    id: 'gemini',
    kind: 'gemini',
    engine: 'gemini',
    label: 'Gemini API (cloud)',
    status: geminiGroup?.status ?? 'fallback',
    ...(geminiGroup?.error ? { error: geminiGroup.error } : {}),
    models:
      liveGemini.length === 0
        ? curatedGemini
        : [
            ...curatedGemini.filter((c) => liveGemini.some((l) => l.id === c.id)),
            ...liveGemini
              .filter((l) => !curatedGemini.some((c) => c.id === l.id))
              .map((l) => ({ id: l.id, label: l.label, engine: 'gemini' as const })),
          ],
  };
  const ollamaGroup = catalog?.groups.find((g) => g.kind === 'ollama');
  const local: ModelOptionGroup = {
    id: 'ollama',
    kind: 'ollama',
    engine: 'local',
    label: 'Local Ollama (default, on-device)',
    /* No catalog yet: nothing listed, so nothing to offer (installed-only). */
    status: ollamaGroup?.status ?? 'error',
    ...(ollamaGroup?.error ? { error: ollamaGroup.error } : {}),
    models:
      ollamaGroup?.status === 'ok'
        ? buildLocalModelOptions(ollamaGroup.models.map((m) => ({ name: m.model })), curated.filter((m) => m.engine === 'local'))
        : [],
  };
  const endpoints: ModelOptionGroup[] = opts.includeEndpoints
    ? (catalog?.groups ?? [])
        .filter((g) => g.kind === 'endpoint')
        .map((g) => ({
          id: g.id,
          kind: 'endpoint' as const,
          engine: 'openai' as const,
          label: g.label,
          status: g.status,
          ...(g.error ? { error: g.error } : {}),
          models: g.models.map((m) => ({ id: m.id, label: m.label, engine: 'openai' as const, ...(m.contextTokens ? { hint: `${m.contextTokens.toLocaleString()}-token context` } : {}) })),
        }))
    : [];
  return [gemini, local, ...endpoints];
}

/** Every analyzer picker's groups (#3084): Gemini (catalog, curated fallback), the
    installed Ollama tags, then each saved endpoint that has listed models. */
export function buildAnalyzerPickerGroups(
  input: {
    localTags: Array<{ name: string; size?: number }>;
    catalog: AnalyzerCatalog | null;
    endpoints: ReadonlyArray<{ id: string; name: string }>;
  },
  curated: ModelOption[] = MODEL_OPTIONS,
): ModelOptionGroup[] {
  const fromCatalog = buildCatalogOptionGroups(input.catalog, { includeEndpoints: true }, curated);
  const gemini = fromCatalog.find((g) => g.kind === 'gemini')!;
  const local: ModelOptionGroup = {
    id: 'ollama',
    kind: 'ollama',
    engine: 'local',
    label: 'Local Ollama (default, on-device)',
    status: 'ok',
    models: buildLocalModelOptions(input.localTags, curated.filter((m) => m.engine === 'local')),
  };
  const endpointGroups = input.endpoints
    .map((e) => fromCatalog.find((g) => g.kind === 'endpoint' && g.id === e.id))
    .filter((g): g is ModelOptionGroup => g !== undefined && g.models.length > 0)
    .map((g) => ({ ...g, label: `${g.label} (OpenAI-compatible)` }));
  return [gemini, local, ...endpointGroups];
}
