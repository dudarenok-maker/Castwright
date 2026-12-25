/* Voice-style persona generator (plan 108 Wave 4 dependency; engine choice #3084 W4, spec §10).

   Every cast member gets a short natural-language "voice style" persona —
   a Qwen voice-design `instruct` like:
     "A bright teenage girl's voice, medium-high pitch and mid-paced, warm
      and lightly playful with a faintly nervous edge, suited to expressive
      character dialogue."
   The Qwen sidecar designs a bespoke voice FROM such a persona
   (`POST /qwen/design-voice {voiceId, instruct, …}`), so the persona is the
   editable, durable seed of a character's designed voice.

   Locked decisions (user 2026-05-24):
     (a) the Gemini model is `analyzer.gemini.voiceStyleModel` (default
         gemini-3.1-flash-lite, its own free-tier rate-limit bucket);
     (b) ONE call PER CHARACTER — never batch multiple characters into one
         prompt, so a persona can't be contaminated by a neighbour's traits;
     (c) the persona is derived from the character's FULL profile —
         gender, age, role, description, tone metrics, AND their collected
         dialogue evidence quotes (reusing `buildHintFromCast`).

   `analyzer.personaGeneration.engine` picks `auto`, `gemini`, `local` (Ollama) or an
   OpenAI-compatible endpoint model (`openai:<endpointId>::<model>`). `auto` is Gemini
   when a key is saved, else the default analysis model, else no writer (#6222). Every
   engine runs through the analyzer's stage runner free-text path
   (`StageRunner.runFreeText`) and its transport, so the limiter, endpoint
   concurrency, GPU in-flight accounting and request ceilings apply exactly as
   they do to analysis. There is NO cross-provider fallback: a missing key, a
   down daemon, or a missing/unreachable endpoint fails with its own error. */

import { buildHintFromCast, type CastCharacter } from '../tts/synthesise-chapter.js';
import { getCachedUserSettings, getResolvedGeminiApiKey } from '../workspace/user-settings.js';
import { getResolvedOllamaModel, getResolvedOllamaUrl } from '../config/ollama-resolved.js';
import { resolveEndpointApiKey, type AnalyzerEndpoint } from '../workspace/analyzer-endpoints.js';
import { endpointsSharingDevice } from '../gpu/endpoint-eviction.js';
import { GeminiAnalyzer, stripCodeFences } from './gemini.js';
import { OllamaAnalyzer, resolveOllamaTemperature, PERSONA_ABSOLUTE_MAX_MS } from './ollama.js';
import { OpenAIAnalyzer } from './openai.js';
import {
  ENDPOINT_ID_PATTERN,
  endpointModelId,
  inferEngineFromModelId,
  parseEndpointModelId,
} from './model-id.js';
import { AnalyzerEndpointMissingError } from './errors.js';
import { assertPersonaReasoningAllowed } from './capabilities.js';
import type { StageRunner } from './runner/stage-runner.js';
import { readPrompt } from '../config/prompts.js';
import { configValue, resolveKnob } from '../config/resolver.js';
import { getKnob } from '../config/registry.js';
import { resolveDefaultAnalysisTarget } from './default-analysis-target.js';

/** Load the voice-style system instruction, resolving through the prompt-fork
    loader so a user-edited fork in ~/.castwright/prompts/prompt.voiceStyle.md
    takes effect on the next call without a restart (apply:'live').

    The skill's `- English.` rule (persona written in English) is INTENTIONAL —
    NOT an i18n gap. Qwen VoiceDesign's `instruct` supports English/Chinese only;
    the spoken language + accent ride a separate `language` + calibration-text
    channel (#1019), and Spanish shipped operator-accepted (#1031) with English
    personas. Do not translate the persona into the book's language — it buys
    nothing and degrades quality. fs-62 (#1034) was closed won't-fix on this
    evidence. See docs/research/2026-06-23-qwen-voicedesign-persona-language.md. */
export async function loadVoiceStyleSkill(): Promise<string> {
  return (await readPrompt('prompt.voiceStyle')).text;
}

/** Voice-style (persona) Gemini model. Sourced from the registry knob
    `analyzer.gemini.voiceStyleModel` (env VOICE_STYLE_MODEL → user override →
    default `gemini-3.1-flash-lite`). Previously this returned a hardcoded
    literal and ignored the knob — srv-48 wires it up. */
export function resolveVoiceStyleModel(): string {
  return configValue<string>('analyzer.gemini.voiceStyleModel');
}

export const NO_PERSONA_WRITER =
  'No model is set up to write voice descriptions. Add a Gemini key or choose a default analysis model in Model Manager.';
export const PERSONA_GEMINI_NEEDS_KEY =
  'Voice descriptions are set to Gemini, but there is no Gemini key. Add one in Model Manager, or change Persona generation engine in Advanced settings.';
export const PERSONA_ENDPOINT_UNREADABLE =
  'Persona generation engine is set to an endpoint model that cannot be read. Pick the model again in Advanced settings.';

/* The id grammar parses an empty model name and an over-long endpoint id, which no request can
   use. Only a hand-edited settings file or a direct API call holds one. */
function isUsableEndpointModel(endpointId: string, model: string): boolean {
  return ENDPOINT_ID_PATTERN.test(endpointId) && model.length > 0;
}

/** The persona engine selection, from `analyzer.personaGeneration.engine` (pattern-validated:
    `auto`, `local`, `gemini`, or `openai:<endpointId>::<model>`). `engine: null` means no model
    can write, and `problem` says why. */
export type PersonaSelection =
  | { engine: 'local'; model: string }
  | { engine: 'gemini'; model: string }
  | { engine: 'openai'; endpointId: string; model: string }
  | { engine: null; problem: string };

export function resolvePersonaSelection(): PersonaSelection {
  const value = configValue<string>('analyzer.personaGeneration.engine');
  if (value === 'local') return { engine: 'local', model: resolvePersonaLocalModel() };
  const endpointModel = parseEndpointModelId(value);
  if (endpointModel) {
    const { endpointId, model } = endpointModel;
    if (!isUsableEndpointModel(endpointId, model)) return { engine: null, problem: PERSONA_ENDPOINT_UNREADABLE };
    return { engine: 'openai', endpointId, model };
  }
  if (value === 'gemini') {
    if (getResolvedGeminiApiKey()) return { engine: 'gemini', model: resolveVoiceStyleModel() };
    /* Old installers wrote PERSONA_GEN_ENGINE=gemini into server/.env, so without a key only a
       value saved in Advanced settings counts as a choice. */
    if (resolveKnob(getKnob('analyzer.personaGeneration.engine')!).source === 'override') {
      return { engine: null, problem: PERSONA_GEMINI_NEEDS_KEY };
    }
  }
  return resolveAutomaticPersonaSelection();
}

/** What `auto` gives, whatever is chosen. */
export function resolveAutomaticPersonaSelection(): PersonaSelection {
  if (getResolvedGeminiApiKey()) return { engine: 'gemini', model: resolveVoiceStyleModel() };
  const target = resolveDefaultAnalysisTarget();
  if (target.engine === 'local') return { engine: 'local', model: explicitPersonaLocalModel() ?? target.model };
  if (target.engine === 'openai' && isUsableEndpointModel(target.endpointId, target.model)) {
    return { engine: 'openai', endpointId: target.endpointId, model: target.model };
  }
  return { engine: null, problem: NO_PERSONA_WRITER };
}

function findEndpoint(endpointId: string): AnalyzerEndpoint | undefined {
  return getCachedUserSettings().analyzerEndpoints.find((e) => e.id === endpointId);
}

/** The writer's display name: 'Gemini', 'Ollama, <model>' or '<endpoint name>, <model>'; null when
    there is none. An endpoint that is not saved any more is named by its id. */
export function personaSelectionLabel(selection: PersonaSelection): string | null {
  if (selection.engine === null) return null;
  if (selection.engine === 'gemini') return 'Gemini';
  if (selection.engine === 'local') return `Ollama, ${selection.model}`;
  const endpoint = findEndpoint(selection.endpointId);
  return endpoint ? `${endpoint.name}, ${selection.model}` : selection.endpointId;
}

/** True when the persona call can land on the card the Qwen VoiceDesign model uses — the condition
    under which cast design must generate personas BEFORE VoiceDesign loads (plan 108) and
    preparePersonaBatch must plan the GPU:
      - local Ollama: always (the rule before #3084);
      - gemini, or no writer: never;
      - an endpoint: W3d's endpointsSharingDevice against Qwen's pinned `cuda:N` (`any` shares every card); a Qwen device that names no
        single card (`auto`, `cuda`, an unreconciled `cuda-uuid:`) fails closed; `cpu`/`mps` never share;
        `gpu: 'none'` never shares; an endpoint id missing from settings fails closed. */
export function personaSharesGpu(selection: PersonaSelection): boolean {
  if (selection.engine === 'local') return true;
  if (selection.engine === null || selection.engine === 'gemini') return false;
  const endpoint = findEndpoint(selection.endpointId);
  if (!endpoint) return true;
  if (endpoint.gpu === 'none') return false;
  const qwenDevice = configValue<string>('tts.qwen.device').trim().toLowerCase();
  if (qwenDevice === 'cpu' || qwenDevice === 'mps') return false;
  if (!/^cuda:\d+$/.test(qwenDevice)) return true;
  /* W3d's same-card rule, not a second copy of it: `any` shares every card, otherwise the exact device key. */
  return endpointsSharingDevice([endpoint], qwenDevice).length > 0;
}

/** Ollama model for the local persona path. Blank ⇒ inherit the analyzer's
    resolved local model (single source of truth, zero extra download). An
    endpoint id (#3084 grammar) is not an Ollama tag, so it inherits too; a bare
    colonless tag (`llama2`) is kept — Ollama resolves it to `:latest`. */
export function resolvePersonaLocalModel(): string {
  return explicitPersonaLocalModel() ?? getResolvedOllamaModel();
}

/** "Persona local model" when it names an Ollama tag, else null. */
function explicitPersonaLocalModel(): string | null {
  const explicit = configValue<string>('analyzer.personaGeneration.localModel').trim();
  return explicit.length > 0 && inferEngineFromModelId(explicit) !== 'openai' ? explicit : null;
}

/* Tone metrics are 0–100. Translate the two that matter most for a voice
   persona (warmth + pace) into plain words so the model anchors on a
   register rather than guessing from raw numbers. Authority/emotion are
   passed through as numbers in the profile block — they nuance the
   description but don't need their own gloss. */
function describeTone(tone: CastCharacter['tone']): string | null {
  if (!tone) return null;
  const parts: string[] = [];
  if (typeof tone.warmth === 'number') {
    parts.push(tone.warmth >= 66 ? 'warm' : tone.warmth <= 33 ? 'cool/detached' : 'neutral warmth');
  }
  if (typeof tone.pace === 'number') {
    parts.push(tone.pace >= 66 ? 'fast-paced' : tone.pace <= 33 ? 'slow, measured' : 'mid-paced');
  }
  if (typeof tone.authority === 'number') {
    parts.push(`authority ${tone.authority}/100`);
  }
  if (typeof tone.emotion === 'number') {
    parts.push(`emotional intensity ${tone.emotion}/100`);
  }
  return parts.length ? parts.join(', ') : null;
}

/* Build the per-character prompt. A short profile block, up to a handful of
   representative dialogue quotes, and an explicit instruction to return ONLY
   the persona. The quotes are the strongest signal for timbre/temperament —
   the model should lean on how the character actually speaks, not just the
   analyzer's labels.

   The requested OUTPUT shape mirrors Qwen3-TTS's official VoiceDesign
   guidance (Alibaba Model Studio docs + the HF model card): a 15–40-word
   descriptive sentence covering gender / age / pitch / pace / timbre / emotion
   that ENDS with a purpose clause ("…for audiobook narration"), and the five
   principles — specificity, multidimensionality, objectivity, originality,
   conciseness. See docs/features/160-voicedesign-persona-format.md.

   The static system instruction lives in skills/audiobook-voice-style.md;
   this function reads it fresh each call (same pattern as loadSkill in
   gemini.ts) so prompt iteration takes effect without a server restart. */
export async function buildVoiceStylePrompt(character: CastCharacter): Promise<string> {
  const systemInstruction = await loadVoiceStyleSkill();
  const hint = buildHintFromCast(character);
  const lines: string[] = [];

  lines.push(`Name: ${character.name ?? character.id}`);
  if (hint.role) lines.push(`Role: ${hint.role}`);
  if (hint.gender) lines.push(`Gender: ${hint.gender}`);
  if (hint.ageRange) lines.push(`Age range: ${hint.ageRange}`);
  if (hint.description) lines.push(`Description: ${hint.description}`);
  const tone = describeTone(hint.tone);
  if (tone) lines.push(`Tone metrics: ${tone}`);

  /* Cap the quote block so a chatty character can't blow the prompt out;
     the first handful are enough to characterise the voice, and shorter
     prompts keep the flash-lite call fast + cheap. */
  const quotes = (hint.evidence ?? []).slice(0, 6);
  if (quotes.length) {
    lines.push('');
    lines.push('Dialogue evidence (how this character actually speaks):');
    for (const q of quotes) lines.push(`- "${q}"`);
  }

  return `${systemInstruction.trimEnd()}

Character profile:
${lines.join('\n')}

Voice-design persona:`;
}

/* Strip anything the model wraps around the persona phrase: code fences,
   a leading "Persona:" label, wrapping quotes, trailing punctuation noise.
   Conservative — collapses internal whitespace/newlines to single spaces
   so a multi-line answer still lands as one clean instruct. */
export function cleanPersona(raw: string): string {
  let s = stripCodeFences(raw).trim();
  /* Local thinking models may ignore think:false and emit a reasoning block
     ahead of the persona. The structured analyzer path is protected by
     constrained decoding; this freeform path is not. Drop a leading
     <think>…</think> (DOTALL) before the rest of the cleanup. */
  s = s.replace(/^\s*<think>[\s\S]*?<\/think>\s*/i, '').trim();
  /* Drop a leading label like "Persona:" / "Voice:" the model sometimes
     prepends despite the instruction. */
  s = s.replace(/^(voice[- ]?design persona|persona|voice style|voice)\s*[:\-—]\s*/i, '');
  /* Collapse newlines + runs of whitespace into single spaces. */
  s = s.replace(/\s+/g, ' ').trim();
  /* Strip a single wrapping pair of quotes (straight or smart). */
  s = s.replace(/^["'“”']+/, '').replace(/["'“”']+$/, '').trim();
  return s;
}

const GEMINI_KEY_REQUIRED =
  'GEMINI_API_KEY is required to generate voice-style personas. ' +
  'Set it in Admin → Model Manager → Gemini API key, ' +
  'or in server/.env for CI / power users.';

/* Build the analyzer for the selected engine and hand back its stage runner. Every selection error
   (no Gemini key, endpoint missing, key stored for another origin) throws HERE, before any prompt is
   built or any request is sent. */
function personaRunner(selection: Exclude<PersonaSelection, { engine: null }>): StageRunner {
  switch (selection.engine) {
    case 'local':
      return new OllamaAnalyzer({ url: getResolvedOllamaUrl(), model: selection.model }).runner;
    case 'gemini': {
      const apiKey = getResolvedGeminiApiKey();
      if (!apiKey) throw new Error(GEMINI_KEY_REQUIRED);
      return new GeminiAnalyzer({ apiKey, model: selection.model }).runner;
    }
    case 'openai': {
      const settings = getCachedUserSettings();
      const endpoint = settings.analyzerEndpoints.find((e) => e.id === selection.endpointId);
      if (!endpoint) throw new AnalyzerEndpointMissingError(selection.endpointId, 'persona');
      /* W3b's resolver: throws AnalyzerKeyOriginError for a key bound to another origin, before any request exists. */
      const apiKey = resolveEndpointApiKey(settings, endpoint, endpoint.baseUrl);
      return new OpenAIAnalyzer({ endpoint, apiKey, model: selection.model }).runner;
    }
  }
}

/** Generate a voice-style persona for ONE character through the engine in `selection`, which the
    caller resolves once per design job or persona request (#6222) — never here.
    `opts` places the LOCAL (Ollama) call only — CPU vs GPU and its keep_alive window, from
    preparePersonaBatch; the Gemini and endpoint transports ignore it.
    - local  → Ollama non-streaming call; LocalUnreachableError when the daemon is down.
    - gemini → Gemini through the limiter; a clear error when no key resolves.
    - openai → the endpoint through its transport; AnalyzerEndpointMissingError /
               AnalyzerKeyOriginError before any call, AnalyzerUnreachableError when it is down.
    - no writer → an Error carrying the selection's `problem`, before anything is built or sent.
    `opts.signal` aborts the call on every engine (the design job passes its own).
    Every engine is bounded by PERSONA_ABSOLUTE_MAX_MS, applied by its transport as
    min(its request ceiling, this) (#3725, owner decision 4.3-B1); that ceiling is terminal.
    Never falls back to another engine. */
export async function generateVoiceStylePersona(
  character: CastCharacter,
  opts: { onCpu?: boolean; keepAlive?: string | number; signal?: AbortSignal },
  selection: PersonaSelection,
): Promise<string> {
  if (selection.engine === null) throw new Error(selection.problem);
  const runner = personaRunner(selection);
  /* P17 + 5.4-D1 — refuse a stored reasoning level the rules no longer offer, or one this model's own
     Test rejected, before the prompt is built or any request exists (after personaRunner, so a
     missing endpoint or a foreign key reports first). */
  assertPersonaReasoningAllowed(
    getCachedUserSettings(),
    selection.engine === 'openai' ? endpointModelId(selection.endpointId, selection.model) : selection.model,
    selection.engine,
  );
  const prompt = await buildVoiceStylePrompt(character);
  const raw = await runner.runFreeText(
    selection.engine === 'local'
      ? {
          prompt,
          signal: opts.signal,
          absoluteMaxMs: PERSONA_ABSOLUTE_MAX_MS,
          /* Main's persona call sent the analyzer's first-attempt temperature to Ollama and none to Gemini. */
          temperature: resolveOllamaTemperature(),
          ollama: { onCpu: opts.onCpu, keepAlive: opts.keepAlive },
        }
      : { prompt, signal: opts.signal, absoluteMaxMs: PERSONA_ABSOLUTE_MAX_MS },
  );
  const persona = cleanPersona(raw);
  if (!persona) {
    throw new Error(`Voice-style generation for "${character.id}" returned an empty persona.`);
  }
  return persona;
}
