---
status: active
shipped: null
owner: null
---

# Voice design without a Gemini key: the persona engine default (#6222, srv-101)

> Status: active (planned; not built)
> Design: `docs/superpowers/specs/2026-12-25-persona-engine-default-design.md` (binding; this plan says how)
> Key files: `server/src/analyzer/default-analysis-target.ts` (new), `server/src/analyzer/voice-style.ts`, `server/src/config/registry.ts`, `server/src/config/resolver.ts`, `server/src/routes/cast-design.ts`, `server/src/routes/user-settings.ts`, `src/components/persona-writer-note.tsx` (new), `src/components/persona-writer-line.tsx` (new)
> URL surface: first-run setup (Analysis), Admin → Model Manager, Advanced settings, the cast page, the profile drawer
> OpenAPI ops: `GET /api/user/settings`, `PUT /api/user/settings`, `PUT /api/user/settings/gemini-key` (one new read-only field)

## Benefit / Rationale

- **User:** a keyless install can design voices without finding a setting, and setup says who writes the descriptions and what is sent to Google.
- **Technical:** one function decides the default analysis model; today `selectAnalyzer()` and the preflight each have a copy.
- **Architectural:** the browser shows who writes; only the server decides.

## Dependency on #433

The branch `feat/server-6222-persona-default` is built on `feat/ops-433-docker-image`, because PR #6153 changes the setup wizard. **The PR of this plan merges only after #6153 has merged.** Until then it stays a draft.

## Global constraints

1. No change for an install with a Gemini key and no engine chosen, or with any other engine chosen.
2. An engine saved in Advanced settings is never replaced. Only `gemini` **from the environment, with no key,** counts as not chosen.
3. No fallback to another model when the selected one fails.
4. For a given engine, when a design job stops and when it fails one character stay as they are. The tests in `cast-design.test.ts` that pin this are not edited, except to set the engine explicitly where they relied on the old default.
5. The browser never works out the writer. It reads `personaWriter`.
6. No hex colours, no new dependency, no new download. Touch targets as in CLAUDE.md.

## Types used by several tasks

```ts
// server/src/analyzer/default-analysis-target.ts (task 1)
export type DefaultAnalysisTarget =
  | { engine: 'local'; model: string }
  | { engine: 'gemini'; model: string }
  | { engine: 'openai'; modelId: string; endpointId: string; model: string }
  | { engine: null; refusal: 'no-gemini-key' }
  | { engine: null; refusal: 'endpoint'; endpointId: string; reason: 'none-chosen' | 'not-saved' | 'not-an-endpoint' | 'engine-mismatch' };
export function resolveDefaultAnalysisTarget(): DefaultAnalysisTarget;

// server/src/analyzer/voice-style.ts (task 2)
export type PersonaSelection =
  | { engine: 'local'; model: string }
  | { engine: 'gemini'; model: string }
  | { engine: 'openai'; endpointId: string; model: string }
  | { engine: null; problem: string };

// settings response (task 4), always present
personaWriter: {
  engine: string | null;        // 'local' | 'gemini' | 'openai:<endpointId>::<model>' | null
  label: string | null;         // 'Gemini' | 'Ollama, qwen3.5:4b' | '<endpoint name>, <model>' | null
  problem: string | null;       // a text below when engine is null, else null
  choice: 'automatic' | 'chosen'; // 'automatic' when the effective value is auto, or env gemini without a key
  lockedByEnv: boolean;         // PERSONA_GEN_ENGINE is set
  sendsChapterTextOnFallback: boolean; // a key exists, the analysis fallback target is gemini, analysis itself is not Gemini
}
```

Problem texts, verbatim, exported once from `voice-style.ts`:

- `NO_PERSONA_WRITER`: "No model is set up to write voice descriptions. Add a Gemini key or choose a default analysis model in Model Manager."
- `PERSONA_GEMINI_NEEDS_KEY`: "Voice descriptions are set to Gemini, but there is no Gemini key. Add one in Model Manager, or change Persona generation engine in Advanced settings."

## Tasks

One commit each, tests first. "Mutation" means: break the line, see the named test go red, restore.

### Task 1 - One function for the default analysis model

Add `resolveDefaultAnalysisTarget()`. It holds the rules `selectAnalyzer()` applies when the request names no model and no engine, in the same order: a local model picked under the Gemini engine; then the saved engine (openai: none-chosen, not-an-endpoint, not-saved; local: a saved endpoint id refuses with engine-mismatch or not-saved, else `getResolvedOllamaModel()`; gemini: refuses without a key, else `getResolvedGeminiAnalysisModel()`). It imports only `config/ollama-resolved.ts`, `workspace/user-settings.ts` and `analyzer/model-id.ts`.

`selectAnalyzer()` calls it for that case and turns a refusal into the error it throws today (same class, same arguments, same text). `preflight.ts` uses it in place of `engineDefaultModelId` where the result is the same; where preflight deliberately does not refuse (an empty id for "none chosen", Gemini without a key), keep its present output.

No behaviour changes. Existing tests of `selectAnalyzer` and preflight pass unedited.

Tests (`default-analysis-target.test.ts`): each branch above; and for each refusal, that `selectAnalyzer()` still throws the present error. Mutation: drop the engine-mismatch branch.
Checks: `npm run check:cycles`.

### Task 2 - The value `auto`

- Registry: `options` gains `auto` first, `pattern` admits it, `default: 'auto'`, help text rewritten, optional `ConfigKnob.formerDefaults?: (string|number|boolean)[]` with `['gemini']` on this knob.
- `envCleanupCandidateKeysFromFileContent` also offers a line whose value is in `formerDefaults`.
- `resolvePersonaSelection()` handles, in this order: an endpoint id; `local`; `gemini` (without a key: from the environment → as `auto`; saved → `{engine:null, problem: PERSONA_GEMINI_NEEDS_KEY}`); `auto`. `auto` is Gemini when a key resolves, else the target of task 1 mapped to a persona selection: a local target uses "Persona local model" when set; a refusal gives `NO_PERSONA_WRITER`. Use `resolveKnob(...).source` for the environment test; do not read `process.env`.
- `personaSharesGpu()` is false for no writer. `generateVoiceStylePersona()` throws an `Error` with `problem` before any prompt is built or request sent.
- `server/.env.example` is regenerated or edited the way `config:sync` / `config:check` expects.

Tests: every row of the design's section 1 and "Effect on existing installs"; an endpoint whose key belongs to another host stays that endpoint; a Gemini model saved under the local engine gives the automatic Ollama model; Clean up offers `PERSONA_GEN_ENGINE=gemini` and does not offer `=local`; in `cast-design.test.ts`, a job with one described and one undescribed character and no writer designs the first and fails the second with `NO_PERSONA_WRITER`, with no request sent. Mutations: treat a saved `gemini` like the environment one; drop the `formerDefaults` condition.

### Task 3 - One selection per job

`generateVoiceStylePersona`, `personaSharesGpu` and `preparePersonaBatch` take the selection as an argument. `runDesignJob` resolves it once and hands it to the pre-pass, the GPU plan and the lazy path. `voice-style/generate` and `generate-all` resolve it once per request. No default argument that resolves again: a forgotten caller must be a type error.

Tests: a key saved between the pre-pass and the design loop changes neither the engine called nor the order; the same for `generate-all`. Mutation: resolve again in the lazy path.

### Task 4 - The server reports the writer

`personaWriter` (above) in `envDerived()` of `server/src/routes/user-settings.ts`, computed by a small function next to it, always present. `openapi.yaml`, `npm run openapi:types`, the mock settings (`src/lib/api.ts`: keyless default gives the local writer; saving a key gives Gemini; removing it goes back). `account-slice` initial state gets a value too.

Tests (route): fresh keyless install; after saving and removing a key; after changing the default model and engine; no writer; environment lock; `sendsChapterTextOnFallback` true and false. The key itself never appears in the response. Mutation: leave the field out when there is no writer.

### Task 5 - The pause question and the settings picker

- `use-local-analyzer-guard.tsx`: with `purpose: 'design'` the target is `account.personaWriter.engine`, compared exactly as the setting's value is today. No writer: never ask.
- Advanced settings: the option `auto` reads "Automatic: <label>", or "Automatic: no model set up".

Tests: automatic + local writer during a render does not ask; an endpoint writer on the render's card asks; the picker label for each kind. Update `seed-same-card-persona.ts` and the e2e spec that uses it. Mutation: use the raw setting again.

### Task 6 - The note under the Gemini key field

`PersonaWriterNote` shows one of the five texts of the design's section 5 plus the fallback sentence. It is placed under `GeminiKeyField` in `step-analysis.tsx` (which passes whether its analyzer check failed) and in `model-settings-form.tsx`. Order of the tests in the component: a chosen `gemini` without a key; key saved and writer Gemini; key saved and another writer; no key and (no writer or analyzer check failed); no key and a writer. The "Clean up" sentence shows only when `lockedByEnv`. The fallback sentence: "If the local model or endpoint cannot be reached during analysis, chapter text is sent to Google too. You can turn that off under Analyzer fallback in Advanced settings."

Tests: five states, the fresh machine without Ollama, both sentences on and off, and that saving a key changes the text without a reload. Mutation: ignore the failed analyzer check.

### Task 7 - The line where a design starts

`PersonaWriterLine` shows "Voice descriptions: <label>" or the problem text. It is placed in `design-scope-picker.tsx` (under the heading), `voice-readiness-gate.tsx` (above the buttons) and `voice-engine-picker.tsx` (by the persona text and its Regenerate button). In the picker it is not a menu item.

Tests: each place, with a writer and without; no other text in those components changes. Mutation: render nothing when there is no writer.

### Task 8 - End to end

One Playwright spec, `e2e/persona-writer.spec.ts`, in mock mode: setup without a key shows the no-key note; saving a key switches it to the Gemini note; the cast page's scope picker names the writer. Run at phone, tablet and desktop width and look at the screenshots.

### Task 9 - Words

Everything in the design's section 7: registry help (final), in-app Help (three topics), wiki pages, plan 284, both release-notes files, `docs/features/INDEX.md`. The wiki's claim that the drawer warns about a missing key is corrected. No text may say that a key is needed to design voices, that Gemini is always the default, or that nothing leaves the computer when a key is saved. New app and release-note sentences follow the Castwright voice rules: plain, concrete, no hype.

### Verification

A verify child checks the whole branch and opens a **draft** PR that says it depends on #6153. The owner's session then, before merging:

1. waits until #6153 has merged and merges `main` in;
2. runs the comparison of the design's section 6 (both sets of descriptions, designed voices for three characters) and gives it to the owner; adds a quality sentence only if it is supported;
3. runs the on-box check: a keyless install with only Ollama designs a full cast, and the same install with an old `PERSONA_GEN_ENGINE=gemini` line does too;
4. runs the review gate, and merges.

If step 3 cannot run before the merge, it becomes a row in the acceptance register.

## Test plan

### Automated coverage

The tests named in each task. Full runs: `npm run typecheck`, `npm run lint`, `npm run config:check`, `npm run check:cycles`, `npm run test`, `npm run test:server`, the new e2e spec, and cloud CI.

### Manual acceptance walkthrough

1. With no key and Ollama running, open setup → Analysis: the note names the local model.
2. Design full cast: the picker names the local model and every character gets a voice.
3. Paste a key in Model Manager: the note changes to Gemini and lists what is sent.
4. Remove the key: it changes back.
5. Stop Ollama and design: the job stops and says Ollama cannot be reached.

## Out of scope

- Phase-specific and per-run models as writers.
- A fallback when the writer fails.
- A line in the new-character toast, Rebaseline or the compare window.

## Ship notes

(to be filled)
