---
status: active
shipped: null
owner: null
---

# Voice design without a Gemini key: the persona engine default (#6222, srv-101)

> Status: active (on-box check and comparison done 2026-12-25, see Ship notes)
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
4. For a given engine, when a design job stops and when it fails one character stay as they are. Assertions about that in `cast-design.test.ts` are not changed. Mock factories, call arguments and an explicitly set engine may change.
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
export function resolvePersonaSelection(): PersonaSelection;
export function resolveAutomaticPersonaSelection(): PersonaSelection; // what `auto` gives, whatever is chosen

// settings response (task 6), always sent; optional in openapi.yaml
personaWriter: {
  engine: string | null;        // 'local' | 'gemini' | 'openai:<endpointId>::<model>' | null
  label: string | null;         // 'Gemini' | 'Ollama, qwen3.5:4b' | '<endpoint name>, <model>' | null
  problem: string | null;       // a text below when engine is null, else null
  choice: 'automatic' | 'chosen'; // 'automatic' when the effective value is auto, or env gemini without a key
  lockedByEnv: boolean;         // the value comes from the environment
  sendsChapterTextOnFallback: boolean; // see task 6
}
```

Problem texts, verbatim. The first three are exported once from `voice-style.ts`; the last is made in `routes/user-settings.ts`, for the report only:

- `NO_PERSONA_WRITER`: "No model is set up to write voice descriptions. Add a Gemini key or choose a default analysis model in Model Manager."
- `PERSONA_GEMINI_NEEDS_KEY`: "Voice descriptions are set to Gemini, but there is no Gemini key. Add one in Model Manager, or change Persona generation engine in Advanced settings."
- `PERSONA_ENDPOINT_UNREADABLE`: "Persona generation engine is set to an endpoint model that cannot be read. Pick the model again in Advanced settings."
- A chosen endpoint that is not saved any more: "Voice descriptions are set to the endpoint "<id>", which no longer exists. Pick a model again in Advanced settings." Locked by the environment: the second sentence is "Change or remove the PERSONA_GEN_ENGINE line in server/.env, then restart Castwright."

## Tasks

One commit each, tests first. "Mutation" means: break the line, see the named test go red, restore. Unless a task says otherwise, each one ends with `npm run typecheck`, `npm run lint`, `npm run test` and `npm run test:server` green: a registry or type change on the server can turn a frontend test red.

### Task 1 - One function for the default analysis model

Add `resolveDefaultAnalysisTarget()`. It holds the rules `selectAnalyzer()` applies when the request names no model and no engine, in the same order: a local model picked under the Gemini engine; then the saved engine (openai: none-chosen, not-an-endpoint, not-saved; local: a saved endpoint id refuses with engine-mismatch or not-saved, else `getResolvedOllamaModel()`; gemini: refuses without a key, else `getResolvedGeminiAnalysisModel()`). It imports only `config/ollama-resolved.ts`, `workspace/user-settings.ts` and `analyzer/model-id.ts`.

`selectAnalyzer()` calls it for that case and turns a refusal into the error it throws today (same class, same arguments, same text).

`preflight.ts` uses it in place of `engineDefaultModelId` **only when the result is a target**. For every refusal, preflight keeps today's output, whatever that is (it deliberately does not refuse; `preflight.test.ts` pins this).

No behaviour changes. Existing tests of `selectAnalyzer` and preflight pass unedited.

Tests (`server/src/analyzer/default-analysis-target.test.ts`): each branch above; and for each refusal, that `selectAnalyzer()` still throws the present error. Mutation: drop the engine-mismatch branch.
Checks: `npm run check:cycles`.

### Task 2 - Resolving `auto`

The shipped default stays `gemini` in this task.

- Registry (`analyzer.personaGeneration.engine`): `options` gains `auto` first; `pattern` admits it.
- `resolvePersonaSelection()`, in this order:
  1. an endpoint id, or `local`: as today;
  2. `gemini` with a key: Gemini;
  3. `gemini` without a key: if `resolveKnob(...).source` is `override`, `{engine: null, problem: PERSONA_GEMINI_NEEDS_KEY}`; otherwise as `auto`;
  4. `auto`: `resolveAutomaticPersonaSelection()`.
- `resolveAutomaticPersonaSelection()` (exported): Gemini when `getResolvedGeminiApiKey()` gives a key; else the target of task 1, where a local target uses "Persona local model" when that is set; a refusal gives `NO_PERSONA_WRITER`.
- `personaSharesGpu()` is false when there is no writer. `generateVoiceStylePersona()` throws an `Error` whose message is `problem`, before any prompt is built or request sent.
- Do not read `process.env`; `resolveKnob` gives the source.

Existing tests that change, because the behaviour they pin changes: `config/registry.test.ts` (options), `src/views/advanced.test.tsx` around line 1242 (the persona row's options), `analyzer/voice-style.test.ts` around line 374 (default engine, no key: "GEMINI_API_KEY is required"). The mocks at the top of `voice-style.test.ts` and its sibling files may be extended.

New tests in a new file `server/src/analyzer/persona-selection.test.ts`, with the real settings, registry and resolver (temporary settings file, no mocks of them): every row of the design's section 1 and of "Effect on existing installs" that concerns resolution; an endpoint whose key belongs to another host stays that endpoint; a Gemini model saved under the local engine gives the automatic Ollama model. Mutation: treat a saved `gemini` like the environment one.
Checks: `npm run config:sync`, `npm run config:check`, `npm run check:cycles`.

### Task 3 - `auto` becomes the default

- Registry: `default: 'auto'`; the final help text (see "Words that are fixed" below); optional `ConfigKnob.formerDefaults?: (string | number | boolean)[]`, with `['gemini']` on this knob.
- `envCleanupCandidateKeysFromFileContent` also offers a line whose value is in `formerDefaults`.
- `server/.env.example` through `npm run config:sync`.

Existing tests that change: `config/registry.test.ts` around line 316 (default), and any test that relied on the old default without setting the engine: set it explicitly there.

New tests: Clean up offers `PERSONA_GEN_ENGINE=gemini` and does not offer `=local`. In a **new** file `server/src/routes/cast-design.persona-writer.test.ts`, which uses the real `voice-style.js` and `persona-gpu-plan.js` and stubs only the network transports and the sidecar: with no writer, a job with one described and one undescribed character designs the first, fails the second with `NO_PERSONA_WRITER`, and sends no model request. Mutations: drop the `formerDefaults` condition; let `generateVoiceStylePersona` go on without a writer.
Checks: `npm run config:check`.

### Task 4 - Test preparation

Tests only. Add `resolvePersonaSelection: () => ({ engine: 'gemini', model: 'test-model' })` to every `vi.mock` factory that replaces `voice-style.js`, so task 5 can call it. The files, in `server/src/routes/` unless a folder is given: `analysis.design-claim-race`, `book-op.design-jobs`, `cast-design.claim-race`, `cast-design.declined-first-design`, `cast-design.scan-blind`, `cast-design`, `qwen-voice.analysis-busy`, `qwen-voice.design-busy-count`, `qwen-voice.design-compare-clone-gate`, `qwen-voice.scan-blind`, `repaired-book-gate-design-sse`, `single-design.analysis-busy`, `single-design.claim-race`, `single-design.declined-clone-gate`, `voice-style`, and `workspace/cast-lock.race` (all `.test.ts`). `git grep -l "voice-style.js'" -- 'server/src/**/*.test.ts'` finds any later addition; a file that does not replace the module needs nothing.

No assertion changes, no mutation. Check: `npm run test:server` and `npm run test:server-slow` pass with the same test count as before.

### Task 5 - One selection per job

Signatures, exactly (the selection is required everywhere; `opts` stays the second argument of `generateVoiceStylePersona`, because tests read it there):

```ts
generateVoiceStylePersona(character, opts, selection: PersonaSelection)
personaSharesGpu(selection: PersonaSelection): boolean
preparePersonaBatch(bookDir: string, selection: PersonaSelection, signal?: AbortSignal)
```

`runDesignJob` resolves the selection once and hands it to the pre-pass, the GPU plan and the lazy path. `voice-style/generate` and `generate-all` resolve it once per request. No default argument that resolves again: a forgotten caller must be a type error.

Callers: `routes/cast-design.ts` (the pre-pass, the `sharesGpu` line and the lazy path), `routes/voice-style.ts` (two places each), `tts/persona-gpu-plan.ts`. Tests whose **calls or argument lists** change: `analyzer/voice-style.test.ts`, `voice-style.endpoint.test.ts`, `voice-style.timeout.test.ts`, `tts/prepare-persona-batch.test.ts`, `routes/cast-design.test.ts`, `routes/voice-style.test.ts`. In a direct call, pass `resolvePersonaSelection()` where the test sets the engine through the environment.

New tests, in `cast-design.persona-writer.test.ts`:
1. Automatic writer is an endpoint with `gpu: 'none'`, no key, two characters without descriptions; a Gemini key is saved after the first description; **both** requests go to the endpoint. (With a writer on the Qwen card the lazy path never writes a description, so that case cannot prove this.)
2. Automatic writer is local; a key is saved during the pre-pass; every description still comes from Ollama and before the first voice design.

And in the voice-style route tests, the first case for `generate-all`. Mutations: resolve again in the lazy path (test 1 goes red); resolve again inside the `generate-all` loop.

### Task 6 - The server reports the writer

`personaWriter` (above) in `envDerived()` of `server/src/routes/user-settings.ts`, computed by a small function next to it, always sent. Rules:

- `openapi.yaml`: described, but **not** in `required`, like its neighbours `resolvedSidecarUrl` and `droppedEndpointEntries`; then `npm run openapi:types`.
- `account-slice` gets no initial value: until the server answers, the browser shows nothing about the writer.
- A chosen endpoint that is not saved any more: `engine` and `label` are null and `problem` names the endpoint id. `resolvePersonaSelection()` is unchanged, so a design job still stops with its own single error.
- `lockedByEnv` is `resolveKnob(...).source === 'env'`.
- `sendsChapterTextOnFallback`: a key resolves, `resolveAnalyzerFallbackTarget()` is `gemini`, and task 1's target is `local` or `openai`.
- The picker label: `routes/config.ts` swaps this knob's value state, as it does for the fallback target, and adds `analyzerEngine.optionLabels.auto` from `resolveAutomaticPersonaSelection()`: "Automatic: <label>" or "Automatic: no model set up". `override-row.tsx` already renders `optionLabels`. It names what Automatic would use, **not** the current writer.
- Mocks in `src/lib/api.ts`: settings (keyless default gives the local writer; saving a key gives Gemini; removing it goes back) and the same option label in the mock config.

Tests (route): fresh keyless install; after saving and removing a key; after changing the default model, the analysis engine, and the persona engine through `PUT /api/config`; no writer; environment lock; an endpoint that is gone; `sendsChapterTextOnFallback` true and false; the option label while `local` is chosen and a key exists reads "Automatic: Gemini". The key itself never appears in the response. Mutation: leave the field out when there is no writer.
Checks: `npm run check:cycles`.

### Task 7 - The pause question

`src/hooks/use-local-analyzer-guard.tsx`: with `purpose: 'design'` the target is `s.account?.personaWriter?.engine`, compared exactly as the setting's value is today. No writer, or no answer from the server yet: do not ask.

Files whose seeding changes: `use-local-analyzer-guard.test.tsx` (its `personaEngine` option seeds the setting today; seed the writer instead), `src/test/seed-same-card-persona.ts` and the tests and e2e spec that use it.

Tests: automatic with a local writer during a render does not ask; an endpoint writer on the render's card asks; no writer does not ask; and Advanced settings shows the server's "Automatic: ..." label (`advanced.test.tsx`). Mutation: use the raw setting again.

### Task 8 - The note under the Gemini key field

New `src/components/persona-writer-note.tsx`. Props: `writer` (the reported field, may be undefined: render nothing), `keySaved` (`apiKeyStatus === 'set'`), `analysisNotReady`. It shows the first that applies; the texts are in the design's section 5:

1. `writer.engine === null && writer.choice === 'chosen'`: `writer.problem`.
2. key saved and `writer.engine === 'gemini'`: the "Key saved" text. Its Clean up sentence shows only when `lockedByEnv`, and ends "with Clean up, then restart Castwright".
3. key saved: "Voice descriptions are written by <label>, not Gemini." With no writer at all, `writer.problem`. A chosen Ollama writer with no installed model (reachable and empty) shows the design's "has no model installed" text instead, with or without a key.
4. no key, and `writer.engine === null` or `analysisNotReady`: the "not set up yet" text.
5. no key: the "also writes" text with the label.

Then the fallback sentence when `sendsChapterTextOnFallback`: "If the local model or endpoint cannot be reached during analysis, chapter text is sent to Google too. You can turn that off under Analyzer fallback in Advanced settings."

`analysisNotReady` is, in `src/components/setup/step-analysis.tsx`, `readiness.blockers.analyzer.status === 'fail'` (not `warn`: a keyless machine with a working Ollama reports `warn`, "no backup analyzer configured"); in `src/components/model-settings-form.tsx`, a writer of `local` with an empty `account.localAnalyzerModels`. Both place the note directly under `GeminiKeyField`. The note never disables anything.

Text no fainter than `text-ink/60` (`faded-text.guard.test.ts`).

Tests: the five states; a fresh machine without Ollama in both places; the wizard with a `warn` check shows the "also writes" text; both optional sentences on and off; saving a key changes the text without a reload. Mutation: ignore `analysisNotReady`.

### Task 9 - The line where a design starts

New `src/components/persona-writer-line.tsx`, which takes `writer` as a prop: "Voice descriptions: <label>", or `writer.problem`, or nothing while `writer` is undefined. Places:

- `src/components/design-scope-picker.tsx`, under the heading, not as a menu item;
- `src/components/voice-engine-picker.tsx`, by the persona text and its Regenerate button;
- `src/modals/voice-readiness-gate.tsx`, above the buttons.

The first two render without a store in their tests, so they take an optional `personaWriter` prop, which `src/views/cast.tsx` and `src/modals/profile-drawer.tsx` read from `s.account?.personaWriter`. The readiness gate reads the store itself.

Tests: each place, with a writer and with none; `cast.tsx` and `profile-drawer.tsx` pass it down; no other text in those components changes. Text no fainter than `text-ink/60`. Mutation: render nothing when there is no writer.

### Task 10 - End to end

One Playwright spec, `e2e/persona-writer.spec.ts`, in mock mode. It sets the three viewports (phone, tablet, desktop) **inside the spec**, because the phone and tablet projects only run `e2e/responsive/`. Cases: setup without a key shows the "also writes" note (mock readiness passes by default) and, with `setup=notready` in the hash, the "not set up yet" note; saving a key switches it to the Gemini note; the cast page's scope picker names the writer. Look at a screenshot of each place at each width: no overflow, readable text.

### Task 11 - Words

Everything in the design's section 7 that is not done yet: in-app Help (`src/data/help-topics.ts`, three topics; `help-topics.test.ts` pins two of the sentences and changes with them), plan 284, both release-notes files, `docs/features/INDEX.md`, and six pages in `docs/wiki/`: `Designing-a-Voice.md` (line 17 says the drawer warns about a missing key; it does not), `Advanced-Settings.md`, `Model-Manager.md`, `Getting-a-Gemini-API-Key.md`, `OpenAI-Compatible-Analyzer-Endpoints.md` and `Troubleshooting.md`. If the registry help changes again, run `npm run config:sync`.

No text may say that a key is needed to design voices, that Gemini is always the default, or that nothing leaves the computer when a key is saved. New app and release-note sentences are plain and concrete, without hype.

Add a row to `docs/testing/onbox-acceptance-register.md` and its live view for the keyless on-box check, by the rules in that file; run `npm run register:build` and `npm run check:onbox-register`. The row stays until the check has been run and recorded. (Done before the merge, so the row was removed on the branch and never reached `main`.)

### Words that are fixed

Registry help: "Which model writes the short voice description behind each designed voice. "auto" (default) uses Gemini when a Gemini key is saved, otherwise your default analysis model. "gemini" uses the Gemini API (Voice-style model); the exception is PERSONA_GEN_ENGINE=gemini in server/.env or the environment with no Gemini key, which counts as "auto". "local" uses Ollama (Persona local model). An OpenAI-compatible endpoint model (openai:<endpoint>::<model>, picked from the list) uses that endpoint, with its rate limits, concurrency and GPU card. If the chosen model fails, no other one is tried: you get a clear message. Saving an endpoint model whose endpoint is not configured is refused."

### Verification

A verify child checks the whole branch and opens a **draft** PR that says it depends on #6153. The owner's session then, before merging:

1. waits until #6153 has merged and merges `main` in;
2. runs the comparison of the design's section 6 (both sets of descriptions, designed voices for three characters) and gives it to the owner; adds a quality sentence only if it is supported;
3. runs the on-box check: a keyless install with only Ollama designs a full cast, and the same install with an old `PERSONA_GEN_ENGINE=gemini` line does too. The outcome is recorded in the ship notes;
4. runs the review gate, and merges.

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

Merged through PR #6274.

**On-box check, 2026-12-25, passed.** Docker image built from `e5e0c6742`, no Gemini key, Ollama `qwen3.5:4b` and the Qwen engine sharing one 8 GB RTX 4070 Laptop GPU, a five-character book without descriptions or voices, Persona generation engine never chosen:

- Design full cast: 5 of 5 characters described and designed, no failures, about 5.5 minutes.
- The same with `PERSONA_GEN_ENGINE=gemini` in the environment: 5 of 5, no failures, the same model.
- Setup, Model Manager and the scope picker each named "Ollama, qwen3.5:4b".

**Comparison, 2026-12-25.** The 13 characters of _The Coalfall Commission_ were described by `gemini-3.1-flash-lite` and by `qwen3.5:4b`, and three of them designed from both. The local descriptions matched age, gender, pitch, pace and texture in every case, but were more generic: "authority" recurs, and one of the twins lost the questioning tone in his profile. Four of the first 13 Gemini calls failed (three timeouts, one dropped connection) and worked when repeated. No sentence about quality was added to the note.
