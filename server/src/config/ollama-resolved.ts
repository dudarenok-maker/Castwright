/* #3141 step 1 — Ollama URL/model resolution, split out of workspace/user-
   settings.ts into its own leaf module. Both values resolve through the
   config resolver (env -> saved Advanced Settings override -> registry
   default), which needs `configValue` from config/resolver.ts; resolver.ts
   itself imports `readConfigOverrides` FROM workspace/user-settings.ts. A
   third module depending on both one-directional edges (this file) keeps
   the graph acyclic instead of closing a cycle by having user-settings.ts
   import back from resolver.ts — a closed cycle there broke
   vi.mock('../workspace/user-settings.js', ...importOriginal...) for every
   OTHER module that mocks it (observed in embed-client.test.ts,
   transcribe-client.test.ts, and analyzer/ollama.test.ts's
   vi.mock('../config/resolver.js', ...) replacing the module resolver.ts
   would have needed to register through). */

import { configValue, resolveKnob } from './resolver.js';
import { getKnob } from './registry.js';
import { getCachedDefaultAnalysisModelIfSet, getResolvedAnalysisEngine } from '../workspace/user-settings.js';
import { inferEngineFromModelId, type AnalysisEngine } from '../analyzer/model-id.js';
import { canonicalOllamaModel } from '../analyzer/ollama-tag.js';

/** Resolved through the config resolver (#3141 step 1): OLLAMA_URL env →
    saved Advanced Settings override (`analyzer.ollama.url`) → registry
    default. The Account `ollamaUrl` field is no longer read here. */
export function getResolvedOllamaUrl(): string {
  const raw = configValue<string>('analyzer.ollama.url');
  return raw.replace(/\/+$/, '');
}

/** Ollama model tag passed to /api/chat. Resolution chain (80be2f1d):
      1. cached `defaultAnalysisModel`, if it has Ollama tag shape (':')
      2. config resolver: OLLAMA_MODEL env → saved Advanced Settings
         override (`analyzer.ollama.model`) → registry default
    The per-request `model` override (see selectAnalyzer) trumps both.
    #3084 P23 (review pass 3, A3): main's own step-1 check ("has a colon")
    also accepts an `openai:<endpointId>::<model>` id, which contains a
    colon too — so does an env/override value at step 2. Both tiers are
    guarded here with the shared grammar (analyzer/model-id.ts): an endpoint
    id at step 1 falls through to step 2; an endpoint id resolved AT step 2
    (env or the saved override — resolveKnob's own chain, not a separate
    tier here) falls back to the registry default directly, since step 2 is
    this function's last tier (never a raw env read — resolveKnob/getKnob
    only, so direct-env-reader-guard stays satisfied). */
export function getResolvedOllamaModel(): string {
  const fromSettings = getCachedDefaultAnalysisModelIfSet();
  if (fromSettings && fromSettings.includes(':') && inferEngineFromModelId(fromSettings) !== 'openai') {
    return fromSettings;
  }
  return getAutomaticOllamaModel();
}

/** The Ollama tag when no model is chosen: step 2 of getResolvedOllamaModel,
    which never reads the saved `defaultAnalysisModel` (#5127). The one place the
    `analyzer.ollama.model` knob is resolved for use, so a tagless value leaves
    here as the name Ollama reports. */
export function getAutomaticOllamaModel(): string {
  const knob = getKnob('analyzer.ollama.model');
  /* Guard the possibly-undefined return from getKnob() (rework #3464 Fix 2).
     This knob is a registered default and should always resolve; matching the
     pattern in select-analyzer.ts, an explicit check is the defensive guard. */
  if (!knob) throw new Error('unknown config key analyzer.ollama.model');
  const resolved = String(resolveKnob(knob).effective);
  if (inferEngineFromModelId(resolved) === 'openai') return String(knob.default);
  return canonicalOllamaModel(resolved);
}

/** What "no model chosen" resolves to for a saved engine (#5127). `null` for
    the OpenAI-compatible engine, which has no default endpoint. */
export function getAutomaticAnalysisModel(engine: AnalysisEngine): string | null {
  if (engine === 'openai') return null;
  if (engine === 'gemini') return configValue<string>('analyzer.gemini.model');
  return getAutomaticOllamaModel();
}

/** The model of a run on the Gemini engine that names none (#5127): a picked Gemini model, else
    the `analyzer.gemini.model` knob (GEMINI_MODEL -> saved override -> registry default). */
export function getResolvedGeminiAnalysisModel(): string {
  const fromSettings = getCachedDefaultAnalysisModelIfSet();
  if (fromSettings && inferEngineFromModelId(fromSettings) === 'gemini') return fromSettings;
  return configValue<string>('analyzer.gemini.model');
}

/** The local Ollama tag picked while the saved engine is Gemini, else null (#5127). A run that
    names no model stays on local Ollama with it: nothing moves to a cloud engine unannounced. */
export function chosenLocalModelUnderGemini(): string | null {
  if (getResolvedAnalysisEngine() !== 'gemini') return null;
  const fromSettings = getCachedDefaultAnalysisModelIfSet();
  return fromSettings && inferEngineFromModelId(fromSettings) === 'local' ? fromSettings : null;
}
