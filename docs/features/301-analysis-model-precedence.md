---
status: active
shipped: null
owner: null
---

# Analysis model precedence: "not chosen" becomes a value `defaultAnalysisModel` can hold (#5127)

> Status: active, revision 4 (design for #5127; four rounds of owner decisions of 2026-12-04 and two adversarial reviews applied; being implemented on `fix/server-5127-analysis-model-precedence`, not yet merged)
> Key files: `server/src/config/ollama-resolved.ts`, `server/src/workspace/user-settings.ts`, `server/src/routes/user-settings.ts`, `server/src/analyzer/index.ts`, `server/src/analyzer/preflight.ts`, `server/src/analyzer/capabilities.ts`, `server/src/analyzer/ollama-tag.ts`, `server/src/config/registry.ts`, `openapi.yaml`, `src/lib/api-types.ts` (generated), `src/lib/models.ts`, `src/lib/account-defaults.ts`, `src/store/ui-slice.ts`, `src/store/account-slice.ts`, `src/store/config-slice.ts`, `src/views/analysing.tsx`, `src/components/model-settings-form.tsx`, `src/components/setup/step-defaults.tsx`, `src/lib/api.ts` (mock), `server/.env.example`
> URL surface: Admin → Model Manager → Defaults for new books → "Analysis model"; the first-run Defaults step; the analysing view
> OpenAPI ops: `GET /api/user/settings`, `PUT /api/user/settings`

Issue: #5127. Found while planning #2639 (`docs/features/299-nullable-sidecar-url.md`).

`file:line` citations were re-checked against `origin/main` at `a17a8234` (2026-12-04) where this revision touched them. That is before plan 299 (#2639) lands. This chain runs only after plan 299 has merged (round 3 decision 8), and plan 299 rewrites parts of `server/src/workspace/user-settings.ts`, `server/src/routes/user-settings.ts`, `src/components/model-settings-form.tsx` and their tests, so line numbers in those files will have moved: an implementer finds each site by the symbol or text named beside the citation. "Ordering with plan 299" lists what a brief must re-check.

## Owner decisions (2026-12-04), binding

**Round 1 (issue comment "Owner decision").**

1. No analysis model chosen in the Account view: `OLLAMA_MODEL` wins, then the `analyzer.ollama.model` Advanced Settings override, then the registry default. The factory `defaultAnalysisModel` counts as not chosen.
2. A model chosen in the Account view beats both.

("Account view" is the issue's name for the "Analysis model" picker, which today lives in Admin → Model Manager.)

**Round 2 ("Owner decisions on draft plan 301"), quoted.**

> 1. **Nothing chosen, no per-run pick:** a UI-started run sends **no** `model`; the server resolves it at run time. The automatic model the browser knows is for display and the residency check only.
> 2. **Custom endpoint engine (`openai`):** the Automatic option is **not offered**. Automatic exists only for the local and Gemini engines.
> 3. **Disk-only marker key** (`defaultAnalysisModelChosen`) is accepted. Known loss: an older build that rewrites the file drops it.
> 4. **Stale tab** that sends the factory model on a save after the upgrade: accepted as a pick. Documented as a known limit.
> 5. **First-run Defaults step** preselects Automatic.
> 6. **Gemini gets the same two rules, in the same plan:** a picked Gemini model beats `GEMINI_MODEL`; with nothing picked, `GEMINI_MODEL` wins. Covers the runs that send no model (script review with an empty model, a blank phase in a split).

**Round 3 ("Owner decisions, round 3"), quoted.**

> 7. **Cross-tab:** the Model Manager form sends `defaultAnalysisModel` only when the user changed the picker.
> 8. **Ordering:** the #5127 chain is decomposed only after the #2639 PR (chain #5135 to #5143) merges.
> 9. **Colon-less tag** (`OLLAMA_MODEL=llama2` read as a Gemini id by the browser): fixed in plan 301, by the server normalising a colon-less `OLLAMA_MODEL` or `analyzer.ollama.model` value to `<tag>:latest` everywhere it resolves the model.

**Round 4 ("Owner decisions, round 4", after the second adversarial review), quoted.**

> 10. **Engine clash:** the "factory model means not chosen" read rule applies only when the saved `analysisEngine` is `local`. Under `gemini` or `openai`, an unmarked `qwen3.5:4b` stays a chosen model, so the run keeps going to local Ollama as it does today. Nothing moves to a cloud engine unannounced.
> 11. **Engine send:** the Model Manager form sends `analysisEngine` only when the user changed it (the engine select, or a model pick that implies one), same as decision 7 for the model.
> 12. **Ollama-canonical spellings:** the server strips a leading `library/` or `registry.ollama.ai/library/` and then adds `:latest`, giving the name Ollama reports. Other namespaces only gain `:latest`.
> 13. **Gate refresh:** the analysing view refetches account settings when it opens, so the Start gate and display use the current automatic model. A failed refetch must not hide the view.

## The bug, observed

Run on 2026-12-04 at `c895a7a5`, with `USER_SETTINGS_FILE` pointing at a scratch file, by a throwaway Vitest test (not committed) that printed what `getResolvedOllamaModel()` returned:

```
cold cache, OLLAMA_MODEL=some:tag -> some:tag
cache seeded with DEFAULT_USER_SETTINGS, OLLAMA_MODEL=some:tag -> qwen3.5:4b
after readUserSettings() of {displayName}, defaultAnalysisModel = qwen3.5:4b , resolver -> qwen3.5:4b
after readUserSettings() with no file, resolver -> qwen3.5:4b
defaults + override analyzer.ollama.model=override:tag, no env -> qwen3.5:4b
```

Three more facts were observed the same way, because the design rests on them:

- A writer on that commit drops a key its schema does not know and writes the factory model back: a file `{displayName, defaultAnalysisModelChosen: true, schemaVersion: 2}` came back from `writeSetupCompletedAt` with `defaultAnalysisModel: "qwen3.5:4b"`, `schemaVersion: 2`, and no `defaultAnalysisModelChosen`.
- That commit reading a file with `"defaultAnalysisModel": null` loses the whole file to defaults (`displayName` came back as `Castwright`). So `null` must never be written to disk.
- Under zod 4 a `.nullable()` field under `.partial()` keeps `null`, rejects `''`, and leaves an omitted key out.

## The problem, in the code

**Layer 1: the server resolver.** `getResolvedOllamaModel` (`server/src/config/ollama-resolved.ts:42-55`) returns the cached `defaultAnalysisModel` when it looks like an Ollama tag, and only otherwise resolves the `analyzer.ollama.model` knob (env `OLLAMA_MODEL`, then the saved override, then the registry default). The field is a required non-empty string (`server/src/workspace/user-settings.ts:293`) whose factory value is `'qwen3.5:4b'` (`:477`), and every read fills missing keys from the defaults before parsing (`deriveSettingsFromRaw`, `:1207`). So the field always holds a tag.

**Layer 2: the frontend sends the factory model on every run.** `ui.selectedModel` starts as `DEFAULT_MODEL` (`src/store/ui-slice.ts:221`) and is re-seeded from `account.defaultAnalysisModel` when settings load or save (`applyAccountDefaults`, `:597`, wired at `:619-624`). The analysing view sends it as the request's `model` unless a per-phase split is active (`src/views/analysing.tsx:465`, `:651`), and sends the account default for a blank phase (`:655`, `:659`); script review sends the account default (`src/views/manuscript.tsx:880`, `:974`). On the server a request `model` is a run pick that beats every saved setting and is stamped `source: 'run-pick'` (`server/src/analyzer/select-analyzer.ts:95-106`, the stamp at `:103`). So for an ordinary analysis started from the UI the resolver is never reached.

**Layer 3: Gemini has the same hole, the other way round.** With engine `gemini` and no request model, `selectAnalyzer` uses the `analyzer.gemini.model` knob and never reads the picked model (`server/src/analyzer/index.ts:157`; `preflight.ts:30`).

## The design

### Storage: nullable field, absent key on disk, a disk-only marker

`defaultAnalysisModel` becomes `string | null` in memory and on the wire. `null` means nobody chose. On disk "not chosen" is an absent key, and a chosen model is written with a companion disk-only key, `defaultAnalysisModelChosen: true` (decision 3). A read turns the factory model without that key into "not chosen", but only while the saved engine is `local` (decision 10).

**What was weighed.**

| Option | What it is | Verdict |
|---|---|---|
| A. Plan 299's mechanism unchanged | Nullable field, `schemaVersion` stamp, and a reserved spelling so a deliberate factory choice is stored differently from what an older build writes back | Does not fit. A URL has a second spelling of the same address. A model tag does not: it is compared by equality in the catalog, the per-model maps, the health check and the pickers. |
| B. Compare with the factory value at read time, nothing else | The resolver treats `qwen3.5:4b` as "not chosen" | A user who deliberately picks the factory model while `OLLAMA_MODEL` names another gets the env model. That breaks decision 2. |
| C. A flag only, field stays a string | "Chosen" is `flag || value differs from factory` | The in-memory field still holds a factory value that is not a choice, so the next reader can repeat this bug. |
| D. Nullable field + factory comparison on read + a disk-only marker (chosen) | Below | Type-checked "not chosen" for every reader; other builds' rewrites are harmless; a deliberate factory pick is storable. |

**Why no `schemaVersion`.** Plan 299 uses the stamp to give old and new files different rules. Here one rule covers both.

### Engine clash: the read rule is for engine `local` only

Decision 10. The factory model is a local Ollama tag. If the saved engine is `gemini` or `openai` and the file holds an unmarked `qwen3.5:4b`, reading it as "not chosen" would send the next run to the saved engine: to Google, or to a refusal. Today that file's runs go to local Ollama, because the browser sends the model and the server routes by the model's own shape. So under those engines the unmarked factory model stays a chosen model.

| Saved engine | File holds unmarked `qwen3.5:4b` | In memory | Picker shows | A UI run | A request with no model |
|---|---|---|---|---|---|
| `local` (or absent) | yes | `null` | `Automatic (<model>)` | sends no model; the server resolves env → override → default | same resolution |
| `gemini` | yes | `'qwen3.5:4b'` (chosen) | "Qwen3.5 4B", with the engine select on Gemini, as today | sends `qwen3.5:4b`; runs on local Ollama, as today | runs on local Ollama with `qwen3.5:4b` (new, see below) |
| `openai` | yes | `'qwen3.5:4b'` (chosen) | "Qwen3.5 4B", no Automatic option, as today | sends `qwen3.5:4b`; runs on local Ollama, as today | refused as `not-an-endpoint` naming `qwen3.5:4b`, as today |

**A request with no model under engine `gemini` and a chosen local tag runs locally.** Today the server sends it to Gemini (`selectAnalyzer({})` follows the saved engine, `server/src/analyzer/index.ts:112`, `:157`), while every UI run for the same settings goes local. The only such requests today come from paths the user does not see, such as the stream middleware's subscribe POST, which carries no body (`src/store/analysis-stream-middleware.ts:320-324`) and starts a run when no job is live. This plan makes them follow the chosen model too, so "nothing goes to Gemini" holds on every path for that file. It only ever moves a run from cloud to local. It is one-directional on purpose: engine `local` with a chosen Gemini id (see "Not covered" below) is not changed, because that would move a no-model run from local to cloud. This is a choice of this plan, listed as overrulable.

**When the user later switches the engine to Local.** The picker has been showing "Qwen3.5 4B" as the chosen model, the save writes the file through this build, and this build writes the marker for any chosen string. So the model stays chosen under `local`, which matches what the picker showed. To get Automatic the user picks it. The model becomes "not chosen" under `local` only if the file reaches `local` + unmarked `qwen3.5:4b` without this build writing it: a hand edit, or a build without this change doing the switch.

**`none-chosen` versus this case.** `none-chosen` (below) is for engine `openai` with no model in memory at all: a file with the key absent or not a string. An unmarked factory model under `openai` is a chosen model and keeps today's `not-an-endpoint` refusal.

### Runs: the browser sends no model unless there is something to send

Decision 1. `ui.selectedModel` becomes `string | null`. `null` means "no per-run pick and no chosen model": every request built from it carries no `model`, and the server resolves at run time. It is seeded from `account.defaultAnalysisModel` (a string or `null`), never from the automatic model.

| State | `ui.selectedModel` | Request `model` | Server source stamp |
|---|---|---|---|
| nothing chosen, no per-run pick | `null` | absent | not `run-pick` (`modelId: null`, `source: 'default'`, `select-analyzer.ts:105`; preflight reports it as `settings`, `preflight.ts:50`) |
| a model chosen in the picker, no per-run pick | that model | that model | `run-pick`, as today |
| a per-run pick | the pick | the pick | `run-pick`, as today |

**Display and the Start gate** use a separate value: `selectedModel || account.automaticAnalysisModel || FALLBACK_ANALYSIS_MODEL`. The server reports `automaticAnalysisModel` in the settings response: what "not chosen" resolves to for the saved engine. It is never sent on a request and never put in a picker's value.

**A quiet refresh keeps that value current.** Account settings are fetched once per app boot (`src/components/layout.tsx:637`), and an Advanced Settings save goes through `/api/config` (`src/store/config-slice.ts:46-76`), which does not touch the account slice. Re-dispatching `fetchAccountSettings` is not safe: its `pending` sets `account.status = 'loading'`, a failure sets `'error'`, which replaces the Account form with "Couldn't load your settings" (`src/views/account.tsx:196`), and its `fulfilled` re-seeds `ui.ttsModelKey` (`src/store/ui-slice.ts:597-624`). So this plan adds a second thunk, **`refreshAccountSettings`** (`account/refresh`):

- `pending` and `rejected` change nothing in the slice (a failure is logged with `console.warn` and the old values stay);
- `fulfilled` applies the response like the other handlers and leaves `status` and `error` alone;
- in `ui-slice` it re-seeds `selectedModel` only, never `ttsModelKey`.

It is dispatched by the four config write thunks after they succeed, and by the analysing view when it opens (decision 13). The account GET makes no network call of its own (`envDerived`, `server/src/routes/user-settings.ts:94-134`), so the analysing view's "a cloud run never probes Ollama" rule is not affected.

**The response can lose a key.** `automaticAnalysisModel` is absent under engine `openai`. Every handler that applies a settings response does `Object.assign(s, a.payload)` (`src/store/account-slice.ts:241-259`, `:294-299`), which never deletes a key, so the old value would stay. One helper, `applySettingsPayload(s, payload)`, replaces those calls: it assigns, then deletes `automaticAnalysisModel` from the slice when the payload has no such key.

**What can still be stale, and why it is safe.** Only the display and the residency gate, never the run: another tab's save (account actions are not broadcast, `src/store/broadcast-middleware.ts:168-192`), or an env change plus a server restart while the analysing view stays open. The run uses the server's current answer because no model is sent. The chip corrects itself at the first phase event (`src/components/analysing/phase-model-chip.tsx:101`); re-opening the view refreshes the gate.

**A model that is not in a picker's list.** Two native selects on the run path show `ui.selectedModel` (`src/routes/index.tsx:1380`, `src/views/analysing.tsx:1856`). A native select whose value matches no option shows its first option. The display model can be absent from the list (an env model while Ollama is unreachable, so no live tags). Each of those selects renders one extra leading option for the display model when it is not among the listed ones.

### Engine `openai`: no Automatic

Decision 2. There is no default endpoint, so "not chosen" has no meaning there.

- **Picker:** while the form's engine is `openai`, the Automatic option is not rendered. If the model is `null` under `openai` anyway, the select shows a disabled placeholder, "Choose an endpoint model", and Save is blocked with one inline line until a model is picked or the engine is changed.
- **Save:** a `PUT` that touches `defaultAnalysisModel` or `analysisEngine` and would leave engine `openai` with a `null` model answers 400 with an issue on `defaultAnalysisModel`. A `PUT` that touches neither key is not refused.
- **If `null` is in memory under `openai` anyway** (a hand-edited file with no model key): `automaticAnalysisModel` is absent from the response, and a run with no model is refused with `AnalyzerEndpointMissingError`, new reason `none-chosen`: "The analyzer engine is OpenAI-compatible, but no endpoint model is chosen."
- **Where the refusal is raised.** Both analysis routes call `preflightTargets` once outside any `try`, after the SSE headers are flushed and the keep-alive timer is running (main route: headers at `server/src/routes/analysis.ts:5404-5407`, the call at `:5528-5530`, the `try` only at `:5578-5589`; subset route: the call at `:9395-9397`, the `try` at `:9436-9454`). A throw there drops the stream with no coded frame and leaves the timer running. (Update: #5202 / PR #5217 wrapped both calls in a `try`; the throw is now logged (`console.error('[analysis] preflight read failed', e)` / `[analysis-subset]`) and the frame is coded through `analyzerSelectionErrorEvent`. The paragraph describes the state this plan was written against.) So `preflightTargets` must not throw for this case: it returns the target with an empty `modelId`, and the refusal is raised by the two things that already run inside the `try`, `runAnalyzerPreflight` (through `assertAnalyzerTargetUsable`, `server/src/analyzer/capabilities.ts:247-250`) and `selectAnalyzer`.

### Gemini: the same two rules

Decision 6. With engine `gemini` and no request model, the model is: the picked model when it is a Gemini id (a string with no `:`), else, when the picked model is a local Ollama tag, that tag on local Ollama ("Engine clash" above), else the `analyzer.gemini.model` knob (`GEMINI_MODEL`, then the override, then the default). Applied at `analyzer/index.ts` (`selectAnalyzer`) and `preflight.ts` (`engineDefaultModelId` and its caller).

**Not changed: the fallback target.** When a local or endpoint run falls back to Gemini, the model stays the knob's (`analyzer/index.ts:270`). A picked Gemini id can exist there: every settings file written by `v1.0.0` to `v1.13.0` holds `gemini-3.1-flash-lite`, and the engine defaults to `local` (`user-settings.ts:310`). For that population: a UI run sends `gemini-3.1-flash-lite` and runs on Gemini, as today; a request with no model runs on local Ollama, as today; and if local Ollama is unreachable and the fallback target is `gemini`, the fallback uses the knob's model, not their picked one, as today. Decision 6 is about a run on the Gemini engine; the fallback target is its own setting with its own help text. Listed as overrulable.

Also not changed, because they are not "a Gemini run with no model": cloud escalation (`routes/analysis.ts:3612`), the fallback label (`analyzer/fallback-target.ts:57`), and the offline eval tool (`analyzer/attribution-eval/run-eval-cli.ts:32`, `:95`; `run-eval.ts:270`).

### A colon-less Ollama tag becomes the name Ollama reports

Decisions 9 and 12. The shared model-id rule reads any id without a `:` as a Gemini id (`server/src/analyzer/model-id.ts:24-27`, mirrored in `src/lib/model-id.ts`). So `OLLAMA_MODEL=llama2` reaches the browser as a cloud model: no residency check, no warm, wrong chip.

**The rule,** applied when the server resolves the Ollama model from the knob:

1. trim;
2. strip one leading `registry.ollama.ai/library/`, or else one leading `library/`;
3. if the last path segment (the text after the final `/`) has no `:`, append `:latest`.

| Value in `OLLAMA_MODEL` or the `analyzer.ollama.model` override | Resolved as | Why |
|---|---|---|
| `llama2` | `llama2:latest` | bare name |
| `library/llama2` | `llama2:latest` | Ollama's default namespace, stripped |
| `registry.ollama.ai/library/llama2` | `llama2:latest` | Ollama's default registry and namespace, stripped |
| `library/llama2:7b` | `llama2:7b` | stripped; already tagged |
| `hf.co/org/model` | `hf.co/org/model:latest` | another namespace: only gains the tag |
| `localhost:5000/ns/model` | `localhost:5000/ns/model:latest` | the `:` is a registry port, not a tag |
| `qwen3.5:4b`, `llama2:latest`, `hf.co/org/model:Q4_K_M` | unchanged | already tagged |
| `llama2@sha256:abc…` | unchanged | the last segment already holds a `:`; passed through as typed |
| `openai:lab::m` (an endpoint id) | the registry default | unchanged existing rule (`ollama-resolved.ts:52-54`), applied first |

**The single choke point** is `getAutomaticOllamaModel()` in `server/src/config/ollama-resolved.ts` (created by Task 4 from today's `:47-54`). It is the only place the `analyzer.ollama.model` knob is resolved for use: `git grep -n "analyzer\.ollama\.model" -- server/src ":!*.test.ts"` finds no other `getKnob`, `resolveKnob` or `configValue` call for that key. `getResolvedOllamaModel()` and `getAutomaticAnalysisModel('local')` both go through it, so the run, `automaticAnalysisModel`, the health check's expected model (`routes/ollama-health.ts:165`), the inventory's default-engine flag (`routes/models-inventory.ts:385`), persona generation's inherited model (`analyzer/voice-style.ts:116`), the fallback target (`analyzer/fallback-target.ts:48`) and the log lines built from them get the canonical form.

**Why not in the config resolver or the registry.** `resolveKnob` (`server/src/config/resolver.ts:16-58`) is generic and also feeds `GET /api/config`. Normalising there would change what the Advanced Settings field shows. That field keeps showing the typed value; its help text explains the rule (Task 8). The stored override is not rewritten.

**The per-model maps already agree.** The keep-alive lookup (`resolveKeepAliveSeconds`, `server/src/analyzer/ollama-settings.ts:53-60`), the capability records (`capabilityRecordKey`, `server/src/analyzer/ollama-tag.ts:24-26`), the reasoning map (`entryForModelTag`, `:14-20`), the digest lookup (`ollama-digest.ts:18-19`) and the inventory's tag match (`routes/models-inventory.ts:134-137`) all treat `x` and `x:latest` as one model. `normalizeModelTag` strips `:latest` to make a map key; the new function builds a model id. They go in opposite directions on purpose and neither is used for the other's job. None of those maps strips `library/`, so an entry a user saved under the literal key `library/llama2` is no longer found for the resolved `llama2:latest`; such a key cannot come from a picker (Ollama reports `llama2:latest`).

**What Ollama reports.** Confirmed on this box's Ollama 0.40.5 by the session coordinating this plan (2026-12-04): `/api/tags` lists a model created under a bare name as `<name>:latest`; `/api/show` resolves a bare name to its `:latest` entry; `hf.co/org/model` and `localhost:5000/ns/model` gain `:latest`. Not confirmed: the name `/api/ps` reports, that `/api/chat` accepts `x:latest` for a model pulled as `x`, and digest references. Those are in "Not verified" and in the on-box row.

**A chosen `defaultAnalysisModel` without a colon** can exist: it is what a Gemini model is. A hand-typed `llama2` in that field is a Gemini id to the server and the browser alike, and it stays one, because nothing can tell it from a Gemini model. The pickers cannot produce it for an Ollama model. The same holds for a per-run pick and the per-phase models. Out of scope.

**Not touched:** the `analyzer.personaGeneration.localModel` knob (`analyzer/voice-style.ts:112-117`).

## The new contract

1. **Type.** `defaultAnalysisModel: string | null` in the stored settings, in `UserSettings` (still under `required`, now `nullable: true`) and in `UserSettingsPatch` (`nullable: true`).
2. **Meaning.** `null`: nobody chose an analysis model. A string: that model was chosen, the factory model included.
3. **The Ollama tag** (`getResolvedOllamaModel`). Highest first:
   1. the chosen model, when it is a string shaped like an Ollama tag (contains `:` and is not an `openai:<endpoint>::<model>` id);
   2. `OLLAMA_MODEL`;
   3. the saved `analyzer.ollama.model` override;
   4. the registry default.

   Steps 2-4 are the knob's own chain, unchanged, including the rule that an endpoint id found there falls back to the registry default. The value they yield goes through the canonical-name rule above. A per-request `model` still beats all four.

   | Stored model | `OLLAMA_MODEL` | Override | Ollama tag |
   |---|---|---|---|
   | `null` | unset | unset | `qwen3.5:4b` (registry default) |
   | `null` | `some:tag` | unset | `some:tag` |
   | `null` | unset | `override:tag` | `override:tag` |
   | `null` | `some:tag` | `override:tag` | `some:tag` |
   | `null` | `llama2` | unset | `llama2:latest` |
   | `gemma3:12b` (chosen) | `some:tag` | `override:tag` | `gemma3:12b` |
   | `qwen3.5:4b` (chosen deliberately) | `some:tag` | `override:tag` | `qwen3.5:4b` |
   | `openai:lab::m` (chosen endpoint) | `some:tag` | unset | `some:tag` (an endpoint id is never an Ollama tag) |

4. **A run with no request model, by saved engine:**

   | Engine | Chosen model | Runs on |
   |---|---|---|
   | `local` | `null`, or anything that is not an Ollama tag | local Ollama, point 3's steps 2-4 |
   | `local` | an Ollama tag | local Ollama, that tag |
   | `local` | an endpoint id | refused `engine-mismatch`, as today |
   | `gemini` | a Gemini id | Gemini, that model |
   | `gemini` | an Ollama tag | local Ollama, that tag |
   | `gemini` | `null`, or an endpoint id | Gemini, the `analyzer.gemini.model` knob |
   | `openai` | an endpoint id | that endpoint |
   | `openai` | any other string | refused `not-an-endpoint`, as today |
   | `openai` | `null` | refused `none-chosen` |

5. **New read-only response field `automaticAnalysisModel`** on `GET`/`PUT /api/user/settings`: what `null` resolves to for the saved `analysisEngine`, reported whether or not a model is chosen. Engine `local`: point 3's steps 2-4. Engine `gemini`: the `analyzer.gemini.model` knob. Engine `openai`: the field is absent. It is NOT in `UserSettings.required`, like `resolvedTtsModelKey` (`openapi.yaml:6437`). It is never stored; a `PUT` that sends it is ignored like any unknown key.
6. **PUT.** `{ "defaultAnalysisModel": null }` clears the choice, except under engine `openai` (400). A string is stored as sent and counts as chosen. An empty string is a 400 (`min(1)` is kept; the `ZodError` maps to 400 at `server/src/routes/user-settings.ts:231-233`). Omitting the key leaves the stored value alone.
7. **Frontend values.** Two helpers in `src/lib/models.ts`, both using `||` so an empty string counts as absent:
   - `effectiveAnalysisModel(account)` = `account.defaultAnalysisModel || account.automaticAnalysisModel || FALLBACK_ANALYSIS_MODEL`: the saved default in effect (labels, reasoning rows, the quota warning).
   - `displayRunModel(selectedModel, account)` = `selectedModel || effectiveAnalysisModel(account)`: the model a run will most likely use (chips, pickers on the run path, the residency gate).

   Neither result is ever sent on a request.
8. **What does not change.** A per-run pick, the per-phase models and their env pins, how a model id maps to an engine, and that a chosen model is sent with a UI run.

## On-disk shape, and other builds sharing the file

**The settings file is shared by default.** It is one per user, `~/.castwright/user-settings.json`, read and written by every checkout's server unless `USER_SETTINGS_FILE` is set (`server/src/workspace/user-settings-path.ts:29-33`). "A build without this change" is every sibling worktree on a branch that has not merged this, and on a development box those servers rewrite the file daily.

**Rule 1: no writer writes `defaultAnalysisModel: null`.** "Not chosen" is the key being absent.

**Rule 2: a chosen model is written with `defaultAnalysisModelChosen: true`; a not-chosen file has neither key.** The marker exists only on disk: not in the zod schema, not in memory, not in the API. `toDiskShape` derives it from the model on every write.

**Rule 3: on read, before the defaults are merged in.** "Engine" is the file's own `analysisEngine`; absent means `local`.

| `defaultAnalysisModel` in the file | Marker | Engine | In memory |
|---|---|---|---|
| absent | any | any | `null` |
| not a string, or `''` | any | any | `null` |
| exactly `qwen3.5:4b` | not `true` | `local` or absent | `null` (a build without this change, or a file from before it, filled it in) |
| exactly `qwen3.5:4b` | not `true` | `gemini` or `openai` | `'qwen3.5:4b'` (chosen; decision 10) |
| exactly `qwen3.5:4b` | `true` | any | `'qwen3.5:4b'` (chosen) |
| any other string | any | any | that string (chosen) |

The read changes memory only. It does not rewrite the file.

**What each side does with the other's file, under engine `local`.**

| File state | A build without this change reads it as | and then writes | This build reads that as |
|---|---|---|---|
| not chosen (key absent) | `qwen3.5:4b` (its default) | `qwen3.5:4b`, no marker | not chosen. Correct. |
| chosen `gemma3:12b` + marker | `gemma3:12b` | `gemma3:12b`, marker dropped | chosen `gemma3:12b`. Correct. |
| chosen `qwen3.5:4b` + marker | `qwen3.5:4b` | `qwen3.5:4b`, marker dropped | not chosen. **The accepted loss.** |

Under engine `gemini` or `openai` the third row has no loss (an unmarked factory model stays chosen), and the first row gains one: a not-chosen file that such a build rewrites comes back as a chosen `qwen3.5:4b`. Under `gemini` that means a file the user had put on Automatic (the `GEMINI_MODEL` model) starts running on local Ollama after a sibling checkout's write. That is the price of decision 10 and it errs toward local.

That build's two raw write-backs (the stranded-backup restore and the migration write-back, `user-settings.ts:1275`, `:1390`) copy file content unparsed, so they keep the marker. Only its six parsing writers drop it.

**The accepted loss, stated plainly.** A deliberate pick of the factory model is forgotten whenever a build without this change rewrites the file through a writer while the saved engine is `local`. On a box with sibling worktrees on older branches that happens routinely. Its effect: the pick becomes "not chosen", so the run uses `OLLAMA_MODEL`, then the override, then the default. That differs from the lost pick only while `OLLAMA_MODEL` or the override names a model other than `qwen3.5:4b` in the checkout you are running. A developer who wants `qwen3.5:4b` in a checkout whose `server/.env` sets `OLLAMA_MODEL` should remove that line rather than rely on the pick surviving.

**Why the factory string is a fixed constant.** It is what builds before this change write for an absent key. Builds from this change on never write a model for an absent key, so the set of fill values never grows, whatever the shipped default becomes.

**Known limit: a stale tab** (decision 4). A browser tab loaded before the upgrade runs the old form, which sends `defaultAnalysisModel: "qwen3.5:4b"` on any Model Manager save. The new server stores that as a pick. Pinned by a route test whose title says so.

**Not covered.** Releases `v1.0.0` to `v1.13.0` shipped the factory value `gemini-3.1-flash-lite` (checked per tag). A file one of them wrote holds that string and is read as a chosen Gemini model, as it is today. What that population gets is set out under "Gemini: the same two rules".

## Ordering with plan 299 (#2639)

**Decision 8: this chain is decomposed only after the #2639 PR (tickets #5135 to #5143) has merged.** Every task is written for the code as plan 299 leaves it.

The two changes share no mechanism: this plan does not read, bump or interpret `schemaVersion`. They edit the same files, which is why they run one after the other.

Plan 299 is part-way through. Its branch `origin/fix/server-2639-nullable-sidecar-url` held two commits on 2026-12-04 (`4c7ca89f`, its Task 1, ticket #5135 closed; `c544732e`, its Task 2). The table says which names were read from that branch's code and which still come only from `docs/features/299-nullable-sidecar-url.md`. **Whoever writes the briefs re-checks each row against `main` after #2639 merges, and each task's first step repeats the check it needs. If a check prints nothing, stop and report: do not guess a replacement.**

| What this plan relies on | Seen in code on the branch at `c544732e`? | Check, on `main` after the merge |
|---|---|---|
| `toDiskShape(merged)`: the one function all six settings writers pass their object through | Yes: `server/src/workspace/user-settings.ts:1046`, six call sites. **It still returns `merged` itself when nothing is pending**; "always a new object", the `null`-`sidecarUrl` drop and the `schemaVersion: 2` stamp arrive with plan 299's Task 3 | `git grep -n "function toDiskShape" -- server/src/workspace/user-settings.ts`, then read the function: it must build a new object on every path |
| `user-settings.disk-shape.guard.test.ts`: fails when a writer writes without `toDiskShape` | Yes | `git ls-files server/src/workspace/user-settings.disk-shape.guard.test.ts` |
| `UserSettings.sidecarUrl` nullable and `resolvedSidecarUrl` in `openapi.yaml`, the generated types and the mock; `setSidecarUrl` removed from the slice | Yes (`openapi.yaml:6452` on the branch; `src/lib/api.ts:7613`) | `git grep -n "resolvedSidecarUrl" -- openapi.yaml src/lib/api.ts` |
| `settingsFile(overrides)`: the test helper that builds fixture files in the shape production writes (spreads `DEFAULT_USER_SETTINGS`, drops a `null` `sidecarUrl`, adds `schemaVersion: 2`) | No. Plan only (its Global constraints, Task 3) | `git grep -n "settingsFile" -- server/src/workspace/user-settings.test.ts` |
| Every writer write carries `schemaVersion: 2`; `envDerived` deletes `schemaVersion` from the response | No. Plan only (Task 3) | `git grep -n "USER_SETTINGS_SCHEMA_VERSION" -- server/src` |
| `deriveSettingsFromRaw` also runs `migrateSidecarUrlChoice`, whose output feeds the write-back | No. Plan only (Task 3) | `git grep -n "migrateSidecarUrlChoice" -- server/src/workspace/user-settings.ts` |
| `explicitlySetKeys`, `wasKeyExplicitlySet` and the `explicitKeys` half of `deriveSettingsFromRaw` are gone | No. Plan only (Task 4) | `git grep -n "explicitKeys\|wasKeyExplicitlySet" -- server/src` prints nothing |
| `envDerived` returns `resolvedSidecarUrl`; the voice engine URL field shows an `Automatic (…)` hint | No. Plan only (Tasks 5, 6) | `git grep -n "resolvedSidecarUrl" -- server/src/routes/user-settings.ts src/components/model-settings-form.tsx` |

What follows for this plan:

- **`schemaVersion`.** This plan's read rule does not look at it. Raw-file assertions here expect `schemaVersion: 2` to be present after any write and never compare a whole file by equality.
- **The `settingsFile` helper would break Rule 1** once the default model is `null`. Task 7 extends it.
- **The read rule stays out of the write-back.** `normalizeAnalysisModelChoice` is applied to the object about to be merged with the defaults, not added to the migration chain whose output is written back.
- **The word "Automatic" is already on the page** for the voice engine URL. This plan's option uses the same word on purpose.

## Every reader of `defaultAnalysisModel`

Found with `git grep -n "defaultAnalysisModel"` over `server/src`, `src`, `apps`, `scripts`, `e2e` and `openapi.yaml`. `apps/`, `scripts/` and `e2e/` have no reader of the field; `e2e/analyzer-endpoints.spec.ts:51-54` drives the picker by test id and keeps working.

**Server.**

| Reader | Today | After |
|---|---|---|
| `config/ollama-resolved.ts:42-46` `getResolvedOllamaModel` | prefers the field when tag-shaped | `null` skips to `OLLAMA_MODEL` → override → default. Callers need no change: `analyzer/index.ts:145`, `:278`; `analyzer/preflight.ts:31`; `analyzer/fallback-target.ts:48`; `analyzer/voice-style.ts:116`; `routes/models-inventory.ts:539`, `:594`; `routes/ollama-health.ts:165`, `:502`; `routes/setup-readiness.ts:174`. |
| `workspace/user-settings.ts:1458` `getCachedDefaultAnalysisModelIfSet` | raw cached value, `undefined` before the first read | also returns `null`; kept, comment rewritten |
| `analyzer/index.ts:120` `selectAnalyzer`, engine `openai` | `opts.model ?? settings.defaultAnalysisModel`, parsed as an endpoint id | `null` with no request model → refusal `none-chosen` |
| `analyzer/index.ts:137` `selectAnalyzer`, engine `local` | refuses a saved endpoint id | `null` is not an endpoint id: no refusal |
| `analyzer/index.ts:157` `selectAnalyzer`, engine `gemini` | never reads the field | reads it: a chosen Gemini id beats the knob; a chosen Ollama tag runs locally |
| `analyzer/preflight.ts:29-30`, `:48-51` | `openai`: the field; `gemini`: the knob | `openai` + `null`: an empty `modelId`, refused inside the route's `try`; `gemini`: as `selectAnalyzer` |
| `analyzer/capabilities.ts:247-250` `assertAnalyzerTargetUsable` | refuses a non-endpoint id under `openai` as `not-an-endpoint` | an empty id under `openai` → `none-chosen` |
| `routes/setup-readiness.ts:47` `defaultEndpointConfigured` | parses the field as an endpoint id | `null` → `false` |
| `workspace/analyzer-endpoints.ts:68`, `:78` endpoint-delete references | lists the field when it names the endpoint | type `string | null`; `null` names no endpoint |
| `routes/user-settings.ts:94-134` `envDerived`, and the `PUT` handler `:166-237` | spreads the stored value | returns `null` plus `automaticAnalysisModel`; refuses `null` under `openai` |

**Frontend.**

| Reader | Today | After |
|---|---|---|
| `store/ui-slice.ts:122`, `:221`, `:518`, `:597-624` | `selectedModel: string`, seeded from the field when truthy | `string | null`, seeded with the field as it is |
| `routes/index.tsx:699` | passes `ui.selectedModel` to the analysing view | passes `ui.selectedModel ?? undefined` |
| `views/analysing.tsx:437`, `:465`, `:480-484`, `:651-659`, `:1134`, `:1856` | sends `model`; falls back to the field for a blank phase; gates on `model ?? MODEL_OPTIONS[0].id` | sends `model` only when there is one; a blank phase sends the chosen model or nothing; display and gate use `displayRunModel`; refreshes settings on open |
| `views/manuscript.tsx:880`, `:963`, `:974`; `store/script-review-thunk.ts:31`, `:256` | sends the field (or `''`) with script review; `model: string` | sends the chosen model or nothing; `model?: string`; the quota warning uses `effectiveAnalysisModel` |
| `views/upload.tsx:40`, `:313`; `routes/index.tsx:1310`, `:1380` | pickers showing `ui.selectedModel` | show `displayRunModel` |
| `views/generation.tsx:451`, `:778-779`, `:1154-1155` | engine and card snapshot from `ui.selectedModel`. Its two `runAnalysisForChapters` calls (`:836`, `:1188`) send no model | the snapshot uses `displayRunModel`; the calls are untouched |
| `hooks/use-local-analyzer-guard.tsx:79`, `:119` | guard target from `ui.selectedModel` | from `displayRunModel` |
| `components/analysing/phase-model-chip.tsx:73-74` | `ui.selectedModel || account.defaultAnalysisModel` | `displayRunModel` |
| `components/analysing/phase-model-swap.tsx:48` | `ui.selectedModel ?? ''`, used only when a pick is explicit | no change |
| `components/analyzer-model-override-badge.tsx:20-27`, `:40` | compares the pick with the saved default; reset dispatches it | compares with `effectiveAnalysisModel`; reset dispatches `account.defaultAnalysisModel` (`null` included) |
| `components/settings/analyzer-request-controls.tsx:23` | "current model" for the reasoning rows | `effectiveAnalysisModel` |
| `components/model-settings-form.tsx` (the Analysis model select, its dirty check, its save payload, the "both phases run on" label) | picker value, sends model and engine on every save | Automatic option; sends the model and the engine only when the user changed them |
| `components/setup/step-defaults.tsx:38`, `:56`, `:103`, `:171` | first-run picker; a pick saves at once | Automatic preselected; picking it saves `null` |
| `components/settings/analyzer-endpoints-section.tsx:352` | writes a chosen endpoint model | unchanged |
| `lib/models.ts:107` `DEFAULT_MODEL` | the frontend default field | the literal `FALLBACK_ANALYSIS_MODEL` |
| `lib/account-defaults.ts:47` | `'qwen3.5:4b'` | `null` |
| `lib/api.ts:7606`, `:8037`, `:8165`, `:8400` (mock) | in-memory copy seeded from the frontend defaults; the mock PUT does not store `analysisEngine` | `null`, an `automaticAnalysisModel` per engine, a stored `analysisEngine`, and the `openai` refusal |
| `store/account-slice.ts:186-188` `setDefaultAnalysisModel` | no caller | removed |
| `store/account-slice.ts:241-259`, `:294-299` | `Object.assign(s, a.payload)` | `applySettingsPayload`; new quiet `refreshAccountSettings` |
| `store/config-slice.ts:46-76` | four config write thunks | each dispatches `refreshAccountSettings` after it succeeds |

## Choices this plan makes that the owner can still overrule

1. **A request with no model under engine `gemini` and a chosen local Ollama tag runs on local Ollama** (today: Gemini). Added so "nothing goes to Gemini" holds on every path for decision 10's file, not only on the paths where the browser sends the model.
2. **The fallback target keeps using the knob's Gemini model** even when a Gemini model is picked under engine `local`.
3. **Switching the engine to Local keeps a model that was chosen under Gemini or a custom endpoint chosen** (it does not become Automatic).
4. **A `PUT` that would leave engine `openai` with a `null` model is a 400,** rather than accepted and refused at run time only.
5. **`null` under `openai` is refused at run time with a new reason, `none-chosen`,** raised inside the routes' `try`, never from `preflightTargets`.
6. **A second, quiet thunk (`refreshAccountSettings`)** rather than reusing `fetchAccountSettings`.
7. **The Automatic option reads `Automatic (<model label>)`,** and plain `Automatic` while the form's unsaved engine differs from the saved one.
8. **Choosing Automatic leaves the Analyzer engine setting alone.**
9. **The read does not rewrite the file** to remove a stale factory model.
10. **A chosen model is still sent with a UI run** and still stamped `run-pick` (see "Out of scope").
11. **The override badge keeps its wording** when the default is the automatic model.
12. **`gemini-3.1-flash-lite` (the factory value before `v1.14.0`) stays a choice.**
13. **The canonical-name rule looks at the last path segment** and strips the two default-namespace prefixes exactly as typed (case-sensitive); the Advanced Settings field keeps showing the typed value.
14. **A native select on the run path shows an extra option** for a display model that is not in its list.
15. **An on-box register row is added** (see "On-box acceptance").

## Benefit / Rationale

- **User:** `OLLAMA_MODEL`, `GEMINI_MODEL` and the Advanced Settings models work for someone who never picked a model. Someone who picks a model gets that model whatever the env says. The picker says which model Automatic means. Nothing that runs locally today starts going to a cloud engine.
- **Technical:** "not chosen" is a value the type forces every reader to handle, on the server and in the browser's run state. A run with nothing chosen is resolved by the server at run time.
- **Architectural:** the same wire shape as plan 299 (`null` plus a read-only resolved field), with no file-version coupling between the two.

## Architectural impact

- **New seams:** `getAutomaticOllamaModel()`, `getAutomaticAnalysisModel(engine)`, `getResolvedGeminiAnalysisModel()` and `chosenLocalModelUnderGemini()` in `config/ollama-resolved.ts`; `canonicalOllamaModel(model)` in `analyzer/ollama-tag.ts`; `normalizeAnalysisModelChoice(raw)` and `OLDER_BUILD_ANALYSIS_MODEL_FILL` in `workspace/user-settings.ts`; the marker step in `toDiskShape`; `AnalyzerEndpointMissingError` reason `none-chosen`; response field `automaticAnalysisModel`; frontend helpers `effectiveAnalysisModel`, `displayRunModel`, `automaticOptionLabel`; `refreshAccountSettings` and `applySettingsPayload` in the account slice.
- **Invariants preserved:** OpenAPI stays the type source; the `server/src/gpu/` import rule is untouched; `config/ollama-resolved.ts` stays a leaf (`ollama-resolved.ts:1-18`); no direct env read is added; the analysing view's cloud-run no-probe rule is untouched.
- **Migration:** none on disk. The read rule covers old files.
- **Reversibility:** rolling back to the previous build is safe for the file (Rule 1).

## Invariants to preserve

1. No writer write holds `defaultAnalysisModel: null`; "not chosen" on disk is an absent key.
2. Every writer write of a chosen model carries `defaultAnalysisModelChosen: true`; no writer write carries the marker without a string model.
3. `defaultAnalysisModelChosen` never appears in a settings object in memory or in an API response.
4. The read turns an unmarked factory model into `null` only when the file's engine is `local` or absent.
5. `getResolvedOllamaModel` never compares the stored model with a factory value.
6. `automaticAnalysisModel`, `effectiveAnalysisModel(...)` and `displayRunModel(...)` are never sent on a request and never stored.
7. A request carries `model` only when `ui.selectedModel` is a string; a blank phase and script review carry a model only when one is chosen.
8. The Automatic option is never rendered while the form's engine is `openai`.
9. `getAutomaticOllamaModel()` is the only place the `analyzer.ollama.model` knob is resolved for use, and it never returns an id without a `:`. `GET /api/config` and the stored override keep the typed value.
10. `preflightTargets` does not throw for any saved-settings state.
11. `refreshAccountSettings` never changes `account.status`, `account.error` or `ui.ttsModelKey`.
12. No run that goes to local Ollama before this change goes to a cloud engine after it.

## Task breakdown

One branch, one PR: `fix/server-5127-analysis-model-precedence`, title `fix(server,frontend): let the env and Advanced Settings analysis models apply when none is chosen (#5127)`, body `Closes #5127`. Multi-scope, so review depth is `high`.

Each task is one commit: one change, its tests, and its mutation checks (apply the mutation, run the named test, paste the failing output into the task's report, restore, see green; the commit holds only the restored code). Tasks run in this order. Every commit leaves `npm run typecheck` green.

**Two intermediate states are not "behaves as before":**

- After Task 3 and before Task 7, the Automatic option can be selected by hand, and saving it against the real server answers 400, because the server schema is still a required string. Mock mode is unaffected. Nothing preselects Automatic in that window.
- After Task 2 and before Task 7, a run started before the boot settings fetch has landed sends no model instead of the literal `qwen3.5:4b`.

### Global constraints (every task, every implementer and reviewer run)

- **The real settings file is never touched.** Before and after every run take the sha256 of the real `~/.castwright/user-settings.json` (PowerShell: `Get-FileHash $HOME\.castwright\user-settings.json -Algorithm SHA256`). The two must match.
- **Every manual server start sets `USER_SETTINGS_FILE`** to a scratch file first.
- **Tests** run under `server/src/test-setup.ts:16-19`, which points `USER_SETTINGS_FILE` at a temp file; tests use `USER_SETTINGS_PATH` from the module. A test that writes that file removes it in its own cleanup.
- **Plan 299 must be on `main`.** First step of every task: `git grep -n "function toDiskShape" -- server/src/workspace/user-settings.ts` prints a line. If it prints nothing, stop and report. The other names this plan takes from plan 299 are in the table under "Ordering with plan 299"; a task that uses one re-runs that row's check.
- **Line numbers are from before plan 299.** In `user-settings.ts`, `routes/user-settings.ts`, `model-settings-form.tsx`, `account-defaults.ts`, `account-slice.ts`, `src/lib/api.ts` and their tests, find each site by the symbol or text named beside the citation.
- Server test command form: `npm --prefix server run test -- <path relative to server/>`. Frontend: `npm test -- <path>`.
- Work only in the implementation worktree.

### Task 1. The reproducing tests: one test per precedence tier

*Benefit (technical):* the bug is pinned by tests that fail for the stated reason before any code changes.

- **Background.** `getResolvedOllamaModel` (`server/src/config/ollama-resolved.ts:42-55`) returns the cached `defaultAnalysisModel` whenever it is tag-shaped. The settings cache always holds at least the factory `'qwen3.5:4b'` once warm (`server/src/workspace/user-settings.ts:477`), so `OLLAMA_MODEL` and the `analyzer.ollama.model` override never apply. The existing tests in `server/src/config/ollama-resolved.test.ts` avoid the bug by resetting the cache or seeding `defaultAnalysisModel: ''`.
- **What:** a new file `server/src/config/ollama-resolved.precedence.test.ts`. No production code changes. An `afterEach` restores `OLLAMA_MODEL`, calls `_resetUserSettingsCache()`, and removes `USER_SETTINGS_PATH` if it exists. Seed the cache with `_setUserSettingsCacheForTest`. Tests marked "fails today" use `it.fails(...)`. Each `it.fails` body contains exactly one `expect`, as its last statement.
  - P1 (fails today): cache seeded with `{ ...DEFAULT_USER_SETTINGS }`, `OLLAMA_MODEL=some:tag` → `some:tag`.
  - P2 (fails today): defaults plus `configOverrides: { 'analyzer.ollama.model': 'override:tag' }`, no env → `override:tag`.
  - P3 (fails today): defaults, env `some:tag` and the override `override:tag` → `some:tag`.
  - P4: defaults, no env, no override → the knob's registry default (`getKnob('analyzer.ollama.model')!.default`). **P4 cannot tell the two sources apart today:** the factory field and the registry default are both `qwen3.5:4b` (`user-settings.ts:477`, `registry.ts:1115`). It becomes a real check in Task 7.
  - P5: `defaultAnalysisModel: 'gemma3:12b'`, env and override both set → `gemma3:12b`.
  - P6 (fails today), through a real read: write `{ "displayName": "Scratch" }` to `USER_SETTINGS_PATH`, reset the cache, `await readUserSettings()`, `OLLAMA_MODEL=some:tag` → `some:tag`.
  - P7, the deliberate factory pick, through the real writer and a real re-read: `await writeUserSettings({ defaultAnalysisModel: 'qwen3.5:4b' })`, reset the cache, `await readUserSettings()`, `OLLAMA_MODEL=some:tag` → `qwen3.5:4b`. It passes today for the wrong reason and must still pass after Task 7.
- **Mutation check, for each of P1, P2, P3 and P6 separately:** change its `it.fails` to `it`, run the file, and paste the failure. Each paste must show an assertion failure with the received value `qwen3.5:4b`, not a thrown error. Restore `it.fails`.
- **Acceptance:** `npm --prefix server run test -- src/config/ollama-resolved.precedence.test.ts` passes with 7 tests; `git status` shows only the new test file and no settings file is left at `USER_SETTINGS_PATH`; four pasted failures, each naming `qwen3.5:4b` as received.
- **Key files:** `server/src/config/ollama-resolved.precedence.test.ts` (new).
- **NOT in scope:** any production code; editing `ollama-resolved.test.ts`.

### Task 2. The wire contract, and a browser run that can carry no model

*Benefit (user / technical):* with nothing chosen and no per-run pick, a run sends no model and the server decides (decision 1). Display and the Start gate get their own value, kept current by a refresh that cannot break a view (decision 13).

- **Background.** `ui.selectedModel` is a `string` (`src/store/ui-slice.ts:122`), starts as the literal `qwen3.5:4b` (`:221`), and is re-seeded from `account.defaultAnalysisModel` only when that is truthy (`:597-607`). `src/routes/index.tsx:699` passes it to the analysing view as `model`, which sends it on the analysis request (`src/views/analysing.tsx:465`, `:651`, `:1134`), falls back to the account default for a blank phase (`:655`, `:659`) and gates Start on that model being resident in Ollama (`:480-484`, `:537`). Script review sends the account default (`src/views/manuscript.tsx:880`, `:974`) through a thunk typed `model: string` (`src/store/script-review-thunk.ts:31`, `:256`). The server treats any request `model` as a run pick that beats every saved setting. Account settings are fetched once per boot (`src/components/layout.tsx:637`); an Advanced Settings save goes through `src/store/config-slice.ts:46-76` and never refreshes them. `fetchAccountSettings` cannot be re-dispatched for that: its `pending` and `rejected` move `account.status` to `loading` / `error`, which hides the Account form (`src/views/account.tsx:196`), and its `fulfilled` re-seeds `ui.ttsModelKey` (`ui-slice.ts:619-624`). Every handler that applies a settings response uses `Object.assign(s, a.payload)` (`src/store/account-slice.ts:241-259`, `:294-299`), which cannot remove a key the response no longer has. `FRONTEND_ACCOUNT_DEFAULTS` is typed `Pick<UserSettings, …>` (`src/lib/account-defaults.ts:12-35`), so once the generated type is `string | null` the existing test at `src/lib/models.test.ts:24-33` no longer compiles (`engineForModelId` takes a `string`). Against the server as it is today (always a string model, no `automaticAnalysisModel`) this task changes one thing only: a run started before the boot fetch lands sends no model.
- **What:**
  - `openapi.yaml`: `UserSettings.defaultAnalysisModel` (`:6406`) gets `nullable: true` and this description: "The analysis model chosen in the Analysis model picker, or null when none was chosen. Null means the server resolves the model at run time: for the local engine OLLAMA_MODEL, then the analyzer.ollama.model Advanced Settings override, then the shipped default; for the Gemini engine the analyzer.gemini.model knob. A chosen model beats those. Never null while analysisEngine is openai. See automaticAnalysisModel." New property `automaticAnalysisModel` (`type: string`, `readOnly: true`, NOT in `required`): "READ-ONLY. The model used when defaultAnalysisModel is null, for the saved analysisEngine. Reported whether or not a model is chosen; absent when analysisEngine is openai. For display and the residency check only: never sent on a request, never stored, ignored on PUT." `UserSettingsPatch.defaultAnalysisModel` (`:6895`) becomes `{ type: string, nullable: true }`. In the `ollamaUrl` description (`:6483`) the last sentence becomes: "The Ollama model tag is the chosen `defaultAnalysisModel` when it has Ollama shape (contains ':'), otherwise the analyzer.ollama.model knob." Run `npm run openapi:types` and commit `src/lib/api-types.ts`.
  - `src/lib/account-defaults.ts`: add `export const FALLBACK_ANALYSIS_MODEL = 'qwen3.5:4b';` (comment: shown before settings load; never sent). Leave `FRONTEND_ACCOUNT_DEFAULTS.defaultAnalysisModel` as it is; Task 3 changes it.
  - `src/lib/models.ts`: `DEFAULT_MODEL = FALLBACK_ANALYSIS_MODEL` (`:107`). Add `effectiveAnalysisModel(account)` and `displayRunModel(selectedModel, account)` exactly as defined in "The new contract", point 7. Add `optionsIncludeModel(groups, id): boolean` (true when any group lists `id`).
  - `src/lib/models.test.ts:24-33`, the "Part 5 — fresh-user default coherence" test: keep the describe block and rewrite its body so it compiles and still protects the same thing: `const model = FRONTEND_ACCOUNT_DEFAULTS.defaultAnalysisModel ?? FALLBACK_ANALYSIS_MODEL;` then the three existing assertions on `model` and on the default engine. Do not delete it. Task 3 tightens it.
  - `src/store/account-slice.ts`:
    - `function applySettingsPayload(s, payload)`: `Object.assign(s, payload)`, then `if (!('automaticAnalysisModel' in payload)) delete s.automaticAnalysisModel;`. Use it in every handler that does `Object.assign(s, a.payload)` today.
    - `export const refreshAccountSettings = createAsyncThunk<UserSettings>('account/refresh', () => api.getUserSettings())`. Handlers: `fulfilled` calls `applySettingsPayload` and sets `hydrated = true`, nothing else; no `pending` handler; `rejected` only `console.warn`s (do the warn in the thunk's own `catch` and rethrow, so the reducer stays pure). It must not be added to any matcher that sets `status` or `error`.
    - Remove the unused reducer `setDefaultAnalysisModel` (`:186-188`) and any test of it. Declare it in the PR body under "Also fixed, found in passing".
  - `src/store/ui-slice.ts`: `selectedModel: string | null` (`:122`), initial `null` (`:221`). `applyAccountDefaults` (`:597-607`): the payload type takes `defaultAnalysisModel: string | null`; when `!s.selectedModelExplicit`, `s.selectedModel = payload.defaultAnalysisModel || null`. `resetSelectedModelToDefault` (`:518`) takes `string | null`. Add one case for `refreshAccountSettings.fulfilled` that applies that same `selectedModel` line and nothing else (it must not touch `ttsModelKey`).
  - `src/store/script-review-thunk.ts:31`, `:256`: `model?: string`. Follow the type through to the API call; `api.reviewScript` already omits an undefined model (`src/lib/api.ts`, `if (model !== undefined) body.model = model`).
  - Request sites send a model only when there is one: `src/routes/index.tsx:699` passes `ui.selectedModel ?? undefined`; in `src/views/analysing.tsx` the blank-phase fallbacks at `:655` and `:659` become `phase0Pick ?? phase0Model ?? (defaultAnalysisModel || undefined)` (and the same for phase 1); `src/views/manuscript.tsx:974` sends `account.defaultAnalysisModel || undefined`.
  - Display and gate sites use `displayRunModel(ui.selectedModel, account)`: `src/views/analysing.tsx:484` (replacing `model ?? MODEL_OPTIONS[0].id`), `:480-481` (the display fallback for a blank phase becomes `effectiveAnalysisModel(account)`), `:1856`; `src/views/upload.tsx:313`; `src/routes/index.tsx:1380`; `src/views/generation.tsx:778-779`, `:1154-1155`; `src/hooks/use-local-analyzer-guard.tsx:119`; `src/components/analysing/phase-model-chip.tsx:73-74`. `src/views/generation.tsx`'s two `runAnalysisForChapters` calls (`:836`, `:1188`) send no model and are not touched.
  - The two native selects (`src/routes/index.tsx:1380`, `src/views/analysing.tsx:1856`): when `optionsIncludeModel(groups, displayModel)` is false, render one leading `<option value={displayModel}>` whose text is `modelLabel(displayModel, catalog)`.
  - Saved-default sites use `effectiveAnalysisModel(account)`: `src/components/settings/analyzer-request-controls.tsx:23`; `src/views/manuscript.tsx:963`; `src/components/analyzer-model-override-badge.tsx:22`, whose reset at `:40` dispatches `account.defaultAnalysisModel ?? null`.
  - `src/components/model-settings-form.tsx` and `src/components/setup/step-defaults.tsx:38`, `:56`: local model state from `account.defaultAnalysisModel ?? ''`, so the files compile. No other picker change here.
  - `src/store/config-slice.ts:46-76`: `saveOverride`, `resetKnob`, `resetGroup` and `resetAllConfig` each call `thunkAPI.dispatch(refreshAccountSettings())` after their API call succeeds, without awaiting it. Import from `./account-slice` (that file does not import `config-slice`).
  - `src/views/analysing.tsx`: one effect that dispatches `refreshAccountSettings()` once when the view mounts (decision 13).
- **Tests:**
  - `src/lib/models.test.ts`: `effectiveAnalysisModel` and `displayRunModel` (chosen, automatic, fallback; an empty string counts as absent); `optionsIncludeModel`.
  - `src/store/ui-slice.test.ts`: the initial `selectedModel` is `null`; `fetchAccountSettings.fulfilled` with `defaultAnalysisModel: null, automaticAnalysisModel: 'some:tag'` leaves it `null`; with a chosen model it becomes that model; with `selectedModelExplicit` true nothing changes; `refreshAccountSettings.fulfilled` with a `resolvedTtsModelKey` different from the current `ttsModelKey` changes `selectedModel` and leaves `ttsModelKey` alone.
  - `src/store/account-slice.test.ts`: (i) a slice holding `automaticAnalysisModel: 'x:y'` that receives a `fetchAccountSettings.fulfilled` payload without that key ends with the key absent; (ii) `refreshAccountSettings.pending` and `.rejected` leave `status` and `error` exactly as they were (start from `status: 'idle'`, and again from `status: 'saving'`); (iii) `refreshAccountSettings.fulfilled` updates `automaticAnalysisModel` and leaves `status` alone.
  - `src/routes/index.test.tsx` (its `analyseManuscript` mock records the options, `:94`; `renderAtAnalysing`, `:224-234`): **(a)** with `ui.selectedModel: null` and `account.defaultAnalysisModel: null, automaticAnalysisModel: 'some:tag'`, the start request's options have `model === undefined`; **(a2)** with `account.analysisEngine: 'gemini', defaultAnalysisModel: 'qwen3.5:4b'` and the seed applied, the options have `model === 'qwen3.5:4b'` (decision 10: this file's run stays local).
  - `src/views/analysing.phase-model-picks.test.tsx` (it captures the options at `:29` and mounts the view directly): **(b)** with only a phase-1 model saved and nothing chosen, the request has `phase1Model` set and `phase0Model === undefined`.
  - `src/views/analysing.test.tsx`: **(c)** with no `model` prop, `account.automaticAnalysisModel: 'some:tag'` and nothing chosen, Start is enabled only when the mocked Ollama health lists `some:tag` as resident; **(d)** the view dispatches one `getUserSettings` call on mount, and when that call rejects the view still renders its Start control and `account.status` is unchanged; **(e)** the failure-card select shows an option for a display model that is not in the option groups.
  - `src/store/config-slice.test.ts`: each of the four thunks triggers one `getUserSettings` call after success and none after a rejected API call; **(f)** with a store holding both slices, `saveOverride({ key: 'analyzer.ollama.model', value: 'other:tag' })` against a mocked API whose next `getUserSettings` returns `automaticAnalysisModel: 'other:tag'` leaves `account.automaticAnalysisModel === 'other:tag'`, `ui.selectedModel === null`, and `account.status` unchanged; and when that `getUserSettings` rejects, `account.status` is still unchanged.
  - `src/store/script-review-thunk.test.ts`: with no `model` in the options, the API call receives `model: undefined`.
- **Mutations, each alone, with the test that must go red:** seed `selectedModel` from `effectiveAnalysisModel(payload)` → the "leaves it `null`" ui-slice test; pass `displayRunModel(...)` as `model` in `routes/index.tsx` → (a); keep the old blank-phase fallback → (b); gate on `MODEL_OPTIONS[0].id` → (c); dispatch `fetchAccountSettings` instead of `refreshAccountSettings` from the view → (d) (`account.status` changes); drop the extra option → (e); remove the dispatch from `saveOverride` → (f); use plain `Object.assign` in the fetch handler → account-slice (i); re-seed `ttsModelKey` in the refresh case → the ui-slice refresh test.
- **Acceptance:**
  - `npm run openapi:types` leaves `git status` clean.
  - `npm run typecheck` passes.
  - `npm test` passes in full.
  - `git grep -n "MODEL_OPTIONS\[0\]\.id" -- src/views/analysing.tsx` returns nothing.
  - `git grep -n "Object.assign(s, a.payload)" -- src/store/account-slice.ts` returns nothing.
  - `git grep -n "setDefaultAnalysisModel" -- src` finds only the form's local state setter.
  - Each mutation's failing output is pasted.
- **Key files:** `openapi.yaml`, `src/lib/api-types.ts`, `src/lib/account-defaults.ts`, `src/lib/models.ts`, `src/lib/models.test.ts`, `src/store/ui-slice.ts`, `src/store/account-slice.ts`, `src/store/config-slice.ts`, `src/store/script-review-thunk.ts`, `src/routes/index.tsx`, `src/views/analysing.tsx`, `src/views/manuscript.tsx`, `src/views/upload.tsx`, `src/views/generation.tsx`, `src/hooks/use-local-analyzer-guard.tsx`, `src/components/analysing/phase-model-chip.tsx`, `src/components/analyzer-model-override-badge.tsx`, `src/components/settings/analyzer-request-controls.tsx`, `src/components/model-settings-form.tsx`, `src/components/setup/step-defaults.tsx`, and the test files named above.
- **NOT in scope:** the Automatic option and anything else about the two pickers (Task 3); `FRONTEND_ACCOUNT_DEFAULTS` and the mock (Task 3); any server file; broadcasting account actions to other tabs; `generation.tsx`'s request calls.

### Task 3. The two pickers: Automatic, and no Automatic for a custom endpoint

*Benefit (user):* "not chosen" can be seen, picked and left, cannot be picked where it has no meaning, and an unrelated save never makes or unmakes a choice.

- **Background.** After Task 2 the frontend can hold `defaultAnalysisModel: null` but neither picker can show or choose it. The Model Manager form keeps the model in a `<select data-testid="account-default-analysis-model">`, keeps the engine in separate local state that the model pick drives (`setAnalysisEngine(engineForModelId(...))` in the select's `onChange`) and that a second select ("Analyzer engine") edits directly, and sends both on every save (the `patch` object in `onSave`). The first-run Defaults step saves on every pick (`handleAnalysisModelChange`, `src/components/setup/step-defaults.tsx:96-107`). Decisions: Automatic is offered for the local and Gemini engines only (2); the first-run step preselects it (5); the form sends the model only when the user changed the picker (7) and the engine only when the user changed it, through the engine select or a model pick that implies one (11). The mock's `mockPutUserSettings` (`src/lib/api.ts:8165`) copies a fixed list of fields and `analysisEngine` is not in it, so in mock mode a saved engine is silently dropped today. The real server still rejects `null` until Task 7; mock mode accepts it from this task on.
- **What:**
  - `src/lib/models.ts`: `export function automaticOptionLabel(engine, account, catalog): string | null`. Returns `null` when `engine === 'openai'`. Otherwise `Automatic (<label>)`, where the label is `modelLabel(account.automaticAnalysisModel, catalog)`, but only when `account.automaticAnalysisModel` is present and `engine === account.analysisEngine`; otherwise plain `Automatic`.
  - `src/components/model-settings-form.tsx`:
    - The select's first option: when `automaticOptionLabel(analysisEngine, account, catalog)` is a string, `<option value="">` with that text. When it is `null` and the model state is `''`, a disabled `<option value="">Choose an endpoint model</option>`. When it is `null` and a model is set, no extra option.
    - `onChange`: for `''` set the model state only; for any other value keep today's two calls.
    - `const analysisModelMissing = analysisEngine === 'openai' && defaultAnalysisModel === ''`. While true, `onSave` returns early (beside the existing `sidecarUrlInvalid` check), the Save button is disabled the same way, and one line with `data-testid="analysis-model-required"` reads "Pick an endpoint model, or change the Analyzer engine."
    - Dirty check: the model term becomes `(defaultAnalysisModel || null) !== account.defaultAnalysisModel`.
    - Save payload: include `defaultAnalysisModel: defaultAnalysisModel || null` only when that model term is true (decision 7), and `analysisEngine` only when `analysisEngine !== account.analysisEngine` (decision 11). Every other field is sent as today.
    - The "both phases run on" label (`data-testid="analyzer-default-model-label"`): when the model state is a string, as today; when it is `''`, the same text as the Automatic option.
  - `src/components/setup/step-defaults.tsx`: the same first option, built with `automaticOptionLabel(account.analysisEngine, account, catalog)` and the same disabled placeholder rule; `handleAnalysisModelChange` sends `{ defaultAnalysisModel: null }` for `''` and today's payload otherwise.
  - `src/lib/account-defaults.ts`: `defaultAnalysisModel: null`; rewrite the comment above it (the lockstep rule now concerns `analysisEngine` and `FALLBACK_ANALYSIS_MODEL`).
  - `src/lib/models.test.ts`, the Part 5 test from Task 2: tighten to `FRONTEND_ACCOUNT_DEFAULTS.defaultAnalysisModel` is `null`; `FRONTEND_ACCOUNT_DEFAULTS.analysisEngine` is `'local'`; `FALLBACK_ANALYSIS_MODEL` contains `:` and `engineForModelId(FALLBACK_ANALYSIS_MODEL)` is `'local'`.
  - Mock, `src/lib/api.ts`:
    - `mockPutUserSettings`: add `analysisEngine` to the fields it stores. Say so in the PR body: mock mode now keeps a saved engine, which it dropped before.
    - `mockGetUserSettings` (`:8037`) and the PUT's return value: `automaticAnalysisModel` is computed from the stored `analysisEngine` at read time: `'qwen3.5:4b'` for `local`, `'gemini-3.5-flash-lite'` for `gemini`, and the key is absent for `openai`.
    - `mockPutUserSettings` throws the server's 400 shape when the patch has a `defaultAnalysisModel` or `analysisEngine` key and the result would be engine `openai` with a `null` model.
    - It already stores a `null` `defaultAnalysisModel` (it filters `undefined` only); confirm.
- **Tests:**
  - `src/lib/models.test.ts`: `automaticOptionLabel` for `local` with a matching saved engine, for `gemini`, for a differing saved engine (plain `Automatic`), and for `openai` (`null`).
  - `src/components/model-settings-form.test.tsx`:
    - with `defaultAnalysisModel: null, automaticAnalysisModel: 'some:tag', analysisEngine: 'local'` the select's value is `''` and its first option's text starts with `Automatic (`;
    - changing another field and saving sends a patch with no `defaultAnalysisModel` key and no `analysisEngine` key;
    - picking a model whose engine equals the saved engine sends the model and no `analysisEngine` key;
    - picking a Gemini model under saved engine `local` sends the model and `analysisEngine: 'gemini'`;
    - changing only the engine select sends `analysisEngine` and no `defaultAnalysisModel` key;
    - picking Automatic over a stored model makes the form dirty, the "both phases" label reads the Automatic text before Save, and saving sends `defaultAnalysisModel: null` and no `analysisEngine` key;
    - with `null` and no other change the form is not dirty;
    - switching the engine select to `gemini` (unsaved) makes the option read plain `Automatic`;
    - switching the engine select to `openai` with the model on Automatic removes the Automatic option, shows `analysis-model-required`, and Save does nothing; picking an endpoint model clears it;
    - with `analysisEngine: 'gemini', defaultAnalysisModel: 'qwen3.5:4b'` the select shows that model selected and the engine select shows Gemini (decision 10's file, displayed as today).
  - `src/components/setup/step-defaults.test.tsx`: with the frontend defaults the select's value is `''` and the selected option starts with `Automatic`; picking a model saves it; picking Automatic afterwards dispatches a save with `defaultAnalysisModel: null`.
  - `src/lib/api.user-settings.mock.test.ts` (create it if no mock settings test exists; check with `git grep -ln "mockPutUserSettings\|putUserSettings" -- "src/lib/*.test.ts"`), through the exported `api` in mock mode: a PUT of `analysisEngine: 'gemini'` is returned by the next GET with `automaticAnalysisModel: 'gemini-3.5-flash-lite'`; a PUT that would leave `openai` with `null` rejects.
  - Playwright, one new case in `e2e/model-manager-dual-model.spec.ts` (it already opens `/#/models`, changes a field in this form and saves): the `account-default-analysis-model` select's value is `''` and its selected option text starts with `Automatic (`; select a listed model, Save, the value is that model; select the Automatic option, Save, the value is `''`.
- **Mutations, each alone, with the test that must go red:** always send `defaultAnalysisModel` → "no `defaultAnalysisModel` key"; always send `analysisEngine` → "no `analysisEngine` key"; compare the raw state in the dirty check → "not dirty"; set the engine when Automatic is picked → the Automatic test's "no `analysisEngine` key"; render the Automatic option under `openai` → the `openai` test; drop the `engine === account.analysisEngine` condition → "plain `Automatic`"; stop the mock storing `analysisEngine` → the mock test.
- **Acceptance:**
  - `npm run typecheck` passes; `npm test` passes in full.
  - `git grep -n "account\.defaultAnalysisModel\|account?\.defaultAnalysisModel" -- src ":!*.test.ts" ":!*.test.tsx"` lists exactly these files: `src/lib/models.ts`, `src/components/model-settings-form.tsx`, `src/components/setup/step-defaults.tsx`, `src/components/analyzer-model-override-badge.tsx`, `src/views/analysing.tsx`, `src/views/manuscript.tsx`.
  - `npx playwright test e2e/model-manager-dual-model.spec.ts e2e/analyzer-endpoints.spec.ts --project=chromium` passes.
  - `npm run test:e2e` passes once at this commit (the mock now keeps a saved engine; any spec that relied on it being dropped shows here).
  - Each mutation's failing output is pasted.
- **Key files:** `src/lib/models.ts`, `src/lib/models.test.ts`, `src/lib/account-defaults.ts`, `src/components/model-settings-form.tsx`, `src/components/model-settings-form.test.tsx`, `src/components/setup/step-defaults.tsx`, `src/components/setup/step-defaults.test.tsx`, `src/lib/api.ts`, the mock test file, `e2e/model-manager-dual-model.spec.ts`.
- **Responsive / touch:** one extra `<option>` in two existing selects and one line of inline text; no layout, target-size or hover change. If `npm run test:e2e:visual` shows a diff on a view that renders either select, report it; do not regenerate a baseline without saying so in the PR body.
- **NOT in scope:** any server file; the badge's wording; a note beside the Advanced Settings model rows; `src/components/settings/analyzer-endpoints-section.tsx`; making the mock's automatic model follow a mock config override.

### Task 4. The server reports the automatic model

*Benefit (user):* the picker can say which model Automatic means, and the Start gate can warm the right one.

- **Background.** The frontend reads an optional `automaticAnalysisModel` from the settings response (Tasks 2-3) and falls back to the literal `qwen3.5:4b` while the server does not send it. `getResolvedOllamaModel` (`server/src/config/ollama-resolved.ts:42-55`) holds the env → override → default chain inline after its saved-model check. The response is built by `envDerived` (`server/src/routes/user-settings.ts:94-134`). This task changes no stored value and no precedence.
- **What:**
  - In `config/ollama-resolved.ts`, move lines `:47-54` (the knob lookup, its guard, and the endpoint-id fallback) into `export function getAutomaticOllamaModel(): string`, and have `getResolvedOllamaModel` call it after its saved-model check. Add `export function getAutomaticAnalysisModel(engine: AnalysisEngine): string | null`: `null` for `'openai'`, `configValue<string>('analyzer.gemini.model')` for `'gemini'`, `getAutomaticOllamaModel()` for `'local'`. Import the `AnalysisEngine` type from `../analyzer/model-id.js`.
  - `envDerived`: compute `const automatic = getAutomaticAnalysisModel(settings.analysisEngine)` and add `automaticAnalysisModel: automatic` to the response only when it is not `null`. Add the optional member to `UserSettingsResponse`.
- **Tests:**
  - `server/src/config/ollama-resolved.test.ts`: `getAutomaticAnalysisModel('local')` follows `OLLAMA_MODEL`, then the override, then the default, and ignores a chosen `defaultAnalysisModel`; `('gemini')` returns the `analyzer.gemini.model` value; `('openai')` returns `null`; an endpoint id in `OLLAMA_MODEL` gives the registry default.
  - `server/src/routes/user-settings.test.ts`: with `OLLAMA_MODEL=some:tag`, `GET` returns `automaticAnalysisModel: 'some:tag'`; after `PUT { analysisEngine: 'gemini' }` the response's value equals the `analyzer.gemini.model` value; with engine `openai` and an endpoint model saved, the response has no `automaticAnalysisModel` key; `PUT { automaticAnalysisModel: 'x:y' }` answers 200 and the next `GET` does not return `x:y`.
- **Mutations, each alone:** return `settings.defaultAnalysisModel` from `envDerived` for the new field → the `some:tag` route test; make `getAutomaticOllamaModel` return the literal `'x:y'` → the `('local')` cases in `ollama-resolved.test.ts`. (Task 1's P4 does not go red until Task 7: the factory field still answers first.)
- **Acceptance:** `npm --prefix server run test -- src/config/ollama-resolved src/routes/user-settings.test.ts` passes; `npm run typecheck` passes; `npm run check:cycles` passes; both mutations' failing output is pasted.
- **Key files:** `server/src/config/ollama-resolved.ts`, `server/src/config/ollama-resolved.test.ts`, `server/src/routes/user-settings.ts`, `server/src/routes/user-settings.test.ts`.
- **NOT in scope:** the schema, the defaults, any disk write, `openapi.yaml` (Task 2), the canonical-name rule (Task 5), the Gemini run path (Task 6).

### Task 5. An Ollama model named without a tag resolves as the name Ollama reports

*Benefit (user):* `OLLAMA_MODEL=llama2` or `library/llama2` is shown, warmed and gated as the local model it is, instead of being read as a cloud model by the browser.

- **Background.** Decisions 9 and 12. The shared model-id rule classifies any id without a `:` as Gemini (`server/src/analyzer/model-id.ts:24-27`; `src/lib/model-id.ts`). The Ollama model the server resolves from the `analyzer.ollama.model` knob (env `OLLAMA_MODEL`, then the Advanced Settings override, then the default) is returned as typed, so a bare `llama2` reaches the settings response's `automaticAnalysisModel` and the health check without a tag, and the analysing view treats it as a cloud run. Ollama 0.40.5 on the development box lists a model created under a bare name as `<name>:latest` in `/api/tags` and resolves a bare name to that entry in `/api/show`; `library/` and `registry.ollama.ai/library/` are its default namespace and registry. The repo's per-model maps already treat `x` and `x:latest` as one model (`normalizeModelTag`, `entryForModelTag`, `capabilityRecordKey` in `server/src/analyzer/ollama-tag.ts`; `resolveKeepAliveSeconds` in `server/src/analyzer/ollama-settings.ts:53-60`). After Task 4 the knob is resolved in exactly one function, `getAutomaticOllamaModel()` in `server/src/config/ollama-resolved.ts`; confirm with `git grep -n "getKnob('analyzer.ollama.model')\|configValue<string>('analyzer.ollama.model')" -- server/src ":!*.test.ts"`, which must list that function only.
- **What:**
  - `server/src/analyzer/ollama-tag.ts`: `export function canonicalOllamaModel(model: string): string`. Trim. If the result starts with `registry.ollama.ai/library/`, drop that prefix; else if it starts with `library/`, drop that prefix (case-sensitive, at most one prefix). Then take the last path segment (the text after the final `/`, or the whole string): when it contains no `:`, append `:latest`. Return the result. Its doc comment says: this builds the model id Ollama reports; `normalizeModelTag` builds a map key and strips `:latest`; neither is used for the other's job.
  - `server/src/config/ollama-resolved.ts`, in `getAutomaticOllamaModel()`: keep the existing endpoint-id fallback first (an endpoint id returns the registry default), then return `canonicalOllamaModel(resolved)`. Import from `../analyzer/ollama-tag.js` (a leaf whose one import is `model-id.ts`).
  - Nothing in the config resolver, the registry, `GET /api/config` or any stored value changes. No frontend production file changes.
- **Tests:**
  - `server/src/analyzer/ollama-tag.test.ts` (it exists), one table: `llama2` → `llama2:latest`; `library/llama2` → `llama2:latest`; `registry.ollama.ai/library/llama2` → `llama2:latest`; `library/llama2:7b` → `llama2:7b`; `hf.co/org/model` → `hf.co/org/model:latest`; `localhost:5000/ns/model` → `localhost:5000/ns/model:latest`; `myorg/library/x` → `myorg/library/x:latest` (the prefix is only stripped at the start); `qwen3.5:4b`, `llama2:latest`, `hf.co/org/model:Q4_K_M` and `llama2@sha256:abc` unchanged; `'  llama2  '` → `llama2:latest`.
  - `server/src/config/ollama-resolved.test.ts`:
    - N1: `OLLAMA_MODEL=llama2`, cache reset → `getResolvedOllamaModel()` is `llama2:latest`, and `inferEngineFromModelId` of it is `'local'`.
    - N2: no env, `configOverrides: { 'analyzer.ollama.model': 'library/llama2' }`, `defaultAnalysisModel: ''` → `llama2:latest`.
    - N3: `OLLAMA_MODEL=openai:lab::m` → still the registry default.
    - N4: `getAutomaticAnalysisModel('local')` with `OLLAMA_MODEL=llama2` → `llama2:latest`.
    - N5: a chosen `defaultAnalysisModel: 'gemma3:12b'` with `OLLAMA_MODEL=llama2` → `gemma3:12b` (the chosen branch is not touched).
    - One existing assertion changes: the test "ignores an endpoint id in the saved Advanced Settings override" ends by expecting an override of `llama2` to resolve as `llama2`; it now expects `llama2:latest`.
  - `server/src/routes/user-settings.test.ts`: with `OLLAMA_MODEL=llama2`, `GET` returns `automaticAnalysisModel: 'llama2:latest'`.
  - `server/src/routes/config.test.ts`: after saving the override `analyzer.ollama.model = 'llama2'`, the value the config response reports for that key is still `llama2`.
  - `server/src/analyzer/ollama.test.ts`, beside its existing `keepAliveFor` cases (`:320`): with `analyzerKeepAliveByModel: { llama2: 1800 }`, `keepAliveFor('llama2:latest')` is 1800. This pins existing behaviour the change relies on; it passes before the production edit.
  - `src/lib/models.test.ts`: `engineForModelId('llama2:latest')` is `'local'` and `isOllamaModelResident('llama2:latest', ['llama2:latest'])` is `true`. Also existing behaviour, pinned.
- **Mutations, each alone, with the test that must go red:** remove the `canonicalOllamaModel` call from `getAutomaticOllamaModel` → N1, N2, N4 and the user-settings route test; test the whole string for a `:` instead of the last segment → the `localhost:5000/ns/model` row; drop the prefix strip → the two `library/` rows and N2; strip `library/` anywhere in the string → the `myorg/library/x` row; apply the function in the config resolver instead → the `config.test.ts` case; skip the endpoint-id fallback → N3.
- **Acceptance:** `npm --prefix server run test -- src/analyzer/ollama-tag.test.ts src/analyzer/ollama.test.ts src/config/ollama-resolved src/routes/user-settings.test.ts src/routes/config.test.ts` passes; `npm test -- src/lib/models.test.ts` passes; `npm run typecheck` and `npm run check:cycles` pass; `git diff --stat` shows no file under `src/` other than `src/lib/models.test.ts`; the six mutations' failing output is pasted.
- **Key files:** `server/src/analyzer/ollama-tag.ts`, `server/src/analyzer/ollama-tag.test.ts`, `server/src/analyzer/ollama.test.ts`, `server/src/config/ollama-resolved.ts`, `server/src/config/ollama-resolved.test.ts`, `server/src/routes/user-settings.test.ts`, `server/src/routes/config.test.ts`, `src/lib/models.test.ts`.
- **NOT in scope:** a chosen `defaultAnalysisModel`, a per-run pick or a per-phase model without a colon; the `analyzer.personaGeneration.localModel` knob; rewriting a stored override; changing `normalizeModelTag`, the per-model maps or the model-id grammar; the help text (Task 8).

### Task 6. Gemini: a picked Gemini model beats `GEMINI_MODEL`, and a picked local model never goes to Gemini

*Benefit (user):* the picked model is used by every run on the Gemini engine, including the ones the browser sends no model with; a settings file whose model is a local tag keeps running locally on every path.

- **Background.** Decision 6: with engine `gemini`, a picked Gemini model beats `GEMINI_MODEL`; with nothing picked, `GEMINI_MODEL` wins. Decision 10: under engine `gemini`, a saved `qwen3.5:4b` stays a chosen model so that nothing moves to a cloud engine unannounced. Today `selectAnalyzer` picks the engine from the saved setting when the request has no model (`server/src/analyzer/index.ts:112`), and in the Gemini branch uses `opts.model ?? configValue<string>('analyzer.gemini.model')` (`:157`); the pre-run check does the same (`server/src/analyzer/preflight.ts:30`, `:48-51`). Neither reads the picked model. So with engine `gemini` and a saved `qwen3.5:4b`, a request with no model goes to Gemini today, while every UI run for those settings goes to local Ollama because the browser sends the model. A Gemini id is a string with no `:`; an Ollama tag contains `:` and is not an `openai:<id>::<model>` id (`inferEngineFromModelId`, `server/src/analyzer/model-id.ts`). This task does not depend on the field being nullable.
- **What:**
  - `config/ollama-resolved.ts`:
    - `export function getResolvedGeminiAnalysisModel(): string`: when the cached `defaultAnalysisModel` is a non-empty string and `inferEngineFromModelId` says `'gemini'`, return it; otherwise `configValue<string>('analyzer.gemini.model')`.
    - `export function chosenLocalModelUnderGemini(): string | null`: when the saved engine is `'gemini'` and the cached `defaultAnalysisModel` is a non-empty string that `inferEngineFromModelId` says is `'local'`, return it; otherwise `null`. Read the engine with `getResolvedAnalysisEngine()` and the model with `getCachedDefaultAnalysisModelIfSet()`.
  - `analyzer/index.ts`, `selectAnalyzer`: at the top, when `opts.model` and `opts.engine` are both absent and `chosenLocalModelUnderGemini()` returns a tag, return `selectAnalyzer({ ...opts, model: thatTag, modelSource: 'settings' })`. At `:157`: `opts.model ?? getResolvedGeminiAnalysisModel()`.
  - `analyzer/preflight.ts`: in `preflightTargets`, the default branch (`resolved.modelId === null`, `:48-51`) returns `{ modelId: thatTag, source: 'settings', engine: 'local' }` when `chosenLocalModelUnderGemini()` returns a tag. `engineDefaultModelId` for `'gemini'` returns `getResolvedGeminiAnalysisModel()`.
  - Do not change the other readers of the knob: `analyzer/index.ts:270` (the fallback target), `routes/analysis.ts:3612` (cloud escalation), `analyzer/fallback-target.ts:57` (a label), `analyzer/attribution-eval/run-eval-cli.ts:32`, `:95` and `run-eval.ts:270` (the offline eval tool).
- **Tests:**
  - `server/src/config/ollama-resolved.test.ts`:
    - G1: `defaultAnalysisModel: 'gemini-3.6-flash'`, `GEMINI_MODEL=gemma-4-31b-it` → `getResolvedGeminiAnalysisModel()` is `gemini-3.6-flash`.
    - G2: `defaultAnalysisModel: 'qwen3.5:4b'`, `GEMINI_MODEL=gemma-4-31b-it` → `gemma-4-31b-it`.
    - G3: an endpoint id saved, `GEMINI_MODEL` set → the env value.
    - G7: `chosenLocalModelUnderGemini()` is `'qwen3.5:4b'` for engine `gemini` + `qwen3.5:4b`; `null` for engine `local` + `qwen3.5:4b`, for engine `gemini` + a Gemini id, for engine `gemini` + an endpoint id, and for engine `openai` + `qwen3.5:4b`.
  - `server/src/analyzer/select-analyzer.test.ts`:
    - G4: `selectAnalyzer({})` with engine `gemini`, a Gemini key, `defaultAnalysisModel: 'gemini-3.6-flash'` and `GEMINI_MODEL=gemma-4-31b-it` → `selection.model === 'gemini-3.6-flash'`; with `{ model: 'gemini-3.5-flash-lite' }` the request model still wins.
    - G8: `selectAnalyzer({})` with engine `gemini`, a Gemini key and `defaultAnalysisModel: 'qwen3.5:4b'` → `selection.engine === 'local'` and `selection.model === 'qwen3.5:4b'`.
    - G9, the direction that must NOT change: engine `local` with `defaultAnalysisModel: 'gemini-3.1-flash-lite'`, a Gemini key and no request model → `selection.engine === 'local'`.
  - `server/src/analyzer/preflight.test.ts`:
    - G5: `preflightTargets(['phase0'], undefined, settings)` under engine `gemini` with `gemini-3.6-flash` picked → `modelId: 'gemini-3.6-flash'`, `engine: 'gemini'`.
    - G10: the same call with `qwen3.5:4b` saved → `modelId: 'qwen3.5:4b'`, `engine: 'local'`, and a `source` that is not `'run-pick'`.
  - `server/src/analyzer/select-analyzer.fallback-target.test.ts`:
    - G6: with a local primary, `defaultAnalysisModel: 'gemini-3.1-flash-lite'`, engine `local` and fallback target `gemini`, the fallback model is the knob's value, not the picked one.
- **Mutations, each alone, with the test that must go red:** restore the knob read at `index.ts:157` → G4; restore it in `engineDefaultModelId` → G5; drop the "is a Gemini id" condition in `getResolvedGeminiAnalysisModel` → G2; remove the early return from `selectAnalyzer` → G8; remove the branch from `preflightTargets` → G10; drop the "engine is `gemini`" condition from `chosenLocalModelUnderGemini` → G7's `local` and `openai` rows; make the early return apply to a chosen Gemini id under engine `local` → G9.
- **Acceptance:** `npm --prefix server run test -- src/config/ollama-resolved src/analyzer/select-analyzer.test.ts src/analyzer/select-analyzer.fallback-target.test.ts src/analyzer/preflight.test.ts` passes; `npm run test:server` and `npm run test:server-slow` pass once at this commit (`src/analyzer/gemini.test.ts` is in the slow list, `server/vitest.config.slow.ts:45-57`); `npm run typecheck` and `npm run check:cycles` pass; the seven mutations' failing output is pasted.
- **Key files:** `server/src/config/ollama-resolved.ts`, `server/src/config/ollama-resolved.test.ts`, `server/src/analyzer/index.ts`, `server/src/analyzer/preflight.ts`, `server/src/analyzer/select-analyzer.test.ts`, `server/src/analyzer/select-analyzer.fallback-target.test.ts`, `server/src/analyzer/preflight.test.ts`.
- **NOT in scope:** the fallback target, cloud escalation, the eval tool; engine `local` with a chosen Gemini id; engine `openai`; the help texts (Task 8); any frontend file.

### Task 7. Nullable storage, the read rule, the marker, the resolver, and `openai` with nothing chosen

*Benefit (user / technical):* both halves of round 1: with nothing chosen `OLLAMA_MODEL` and the override apply, and a chosen model, the factory one included, beats them. Nothing that runs locally today moves to a cloud engine.

- **Background.** `defaultAnalysisModel` is `z.string().min(1).max(120)` in `userSettingsSchema` (`server/src/workspace/user-settings.ts`) with the factory value `'qwen3.5:4b'` in `DEFAULT_USER_SETTINGS`. `deriveSettingsFromRaw` runs the read-time migrations, drops invalid endpoint entries, merges the defaults under the file's content and parses. All six settings writers (`writeUserSettings`, `writeGeminiApiKey`, `mutateUserSettings`, `writeUpgradeMeta`, `writeSetupCompletedAt`, `writeTourCompletedAt`) pass their merged object through `toDiskShape` before `writeJsonAtomic`. The settings file is shared with every other checkout's server (`server/src/workspace/user-settings-path.ts:29-33`); a build without this change fails its whole parse on a `null` model and then overwrites the file with defaults, drops any key it does not know, and writes `qwen3.5:4b` back whenever the key is absent (all observed). Decision 10: the factory model without the marker means "not chosen" only while the file's `analysisEngine` is `local` or absent; under `gemini` or `openai` it stays chosen, because reading it as "not chosen" would move that file's runs from local Ollama to the saved engine. Both analysis routes call `preflightTargets` once outside any `try`, after the SSE headers are flushed and a keep-alive timer is running (`server/src/routes/analysis.ts:5404-5407`, `:5528-5530`, `:9395-9397`), so a throw from it drops the stream with no coded frame (Update: #5202 / PR #5217 wrapped both calls in a `try`; the throw is now logged and the frame is coded through `analyzerSelectionErrorEvent`. The cited line numbers describe the state this plan was written against.); the coded-refusal path is the `try` further down (`:5578-5589`, `:9436-9454`), which runs `runAnalyzerPreflight` and `selectAnalyzerForPhase` and sends `analyzerSelectionErrorEvent(e)`. Task 1's tests P1, P2, P3 and P6 are `it.fails` today. The frontend already sends `null` for Automatic and never offers it under engine `openai`.
- **What, in `server/src/workspace/user-settings.ts`:**
  - Schema: `defaultAnalysisModel: z.string().min(1).max(120).nullable()`. `DEFAULT_USER_SETTINGS.defaultAnalysisModel = null`; rewrite the comment above it: the shipped model now lives in the `analyzer.ollama.model` registry default.
  - `export const OLDER_BUILD_ANALYSIS_MODEL_FILL = 'qwen3.5:4b';` with this comment: "What builds before #5127 write for an absent defaultAnalysisModel. Fixed: builds from #5127 on never write a model for an absent key, so this value never changes and nothing is ever added to it, whatever the shipped default becomes."
  - `export function normalizeAnalysisModelChoice(raw: unknown): unknown`: pure, never throws, returns `raw` itself when it is not an object or has nothing to change. It implements the table under "Rule 3" in this plan: delete `defaultAnalysisModel` when it is not a non-empty string; delete it when it equals `OLDER_BUILD_ANALYSIS_MODEL_FILL`, `defaultAnalysisModelChosen` is not `true`, and `raw.analysisEngine` is neither `'gemini'` nor `'openai'`. Call it in `deriveSettingsFromRaw` on the object about to be merged with the defaults (after the endpoint-entry drop). Do NOT feed its output into the value the migration write-back writes: the read must not rewrite the file.
  - `toDiskShape`: when the model is a string, the written object also carries `defaultAnalysisModelChosen: true`; otherwise it carries neither `defaultAnalysisModel` nor `defaultAnalysisModelChosen`. Add the step beside plan 299's `sidecarUrl` step. First read the function: after plan 299 it must build a new object on every path (on plan 299's branch at `c544732e` it still returned `merged` itself when nothing was pending). If any path still returns `merged`, stop and report. Plan 299's guard test `user-settings.disk-shape.guard.test.ts` must still pass unchanged.
  - `getCachedDefaultAnalysisModelIfSet`: return type `string | null | undefined`; rewrite its comment.
- **What, elsewhere:**
  - `server/src/config/ollama-resolved.ts`: rewrite the doc comment of `getResolvedOllamaModel` to the four-step order in "The new contract", point 3.
  - `server/src/analyzer/errors.ts:296-316`: add `'none-chosen'` to the reason union, with the message "The analyzer engine is OpenAI-compatible, but no endpoint model is chosen." Update the comment that lists the reasons.
  - `server/src/routes/failure-taxonomy.ts:1347-1353`: a `none-chosen` branch beside the other two, code `analyzer-endpoint-missing`, with the remediation "Pick an endpoint model as the default analysis model (Model Manager, Analysis model), or change the analyzer engine."
  - `server/src/analyzer/index.ts:118-127`: when engine is `openai`, `opts.model` is absent and `settings.defaultAnalysisModel` is `null`, throw `new AnalyzerEndpointMissingError('', 'settings', 'none-chosen')`. `:137`: parse the saved model only when it is a string.
  - `server/src/analyzer/preflight.ts:29`: for `openai` with a `null` model return `''`. **It must not throw** (see Background).
  - `server/src/analyzer/capabilities.ts:247-250`, `assertAnalyzerTargetUsable`: when `target.engine === 'openai'` and `target.modelId === ''`, throw `new AnalyzerEndpointMissingError('', target.source, 'none-chosen')` before the existing parse.
  - `server/src/routes/setup-readiness.ts:47`: `null` gives `false`.
  - `server/src/workspace/analyzer-endpoints.ts:68`: `defaultAnalysisModel: string | null`; make its reader skip `null`.
  - `server/src/routes/user-settings.ts`, `PUT` handler, after `const stored = await readUserSettings()`: when the body has an own `defaultAnalysisModel` or `analysisEngine` key, compute the engine and the model the save would leave (the body's value when the key is present, else the stored one); when the engine is `openai` and the model is `null`, answer 400 `{ error: 'Invalid user settings.', issues: [{ path: ['defaultAnalysisModel'], message: 'Automatic is not available for the OpenAI-compatible engine. Pick an endpoint model.' }] }` and write nothing.
  - `server/src/config/ollama-resolved.precedence.test.ts`: change every `it.fails` to `it`.
  - **Plan 299's fixture helper.** `git grep -n "settingsFile" -- server/src/workspace/user-settings.test.ts` shows the helper plan 299 added. Extend it: it also drops a `null` `defaultAnalysisModel`, and adds `defaultAnalysisModelChosen: true` when the resulting object holds a string model. Then `git grep -n "JSON.stringify(DEFAULT_USER_SETTINGS" -- "server/src/**/*.test.ts"`: any hit that writes a settings file now writes a `null` model, a shape no writer produces; move it onto the helper. If the helper's name or shape differs from this description, stop and report what is there.
- **Tests,** new unless stated, in `server/src/workspace/user-settings.test.ts`:
  - **S1, six writers, nothing chosen.** Table over the six writers, each starting with no file: `writeUserSettings({ displayName: 'Scratch' })`, `writeGeminiApiKey('k')`, `mutateUserSettings(() => ({ displayName: 'Scratch' }))`, `writeUpgradeMeta({ showWhatsNew: true })`, `writeSetupCompletedAt(...)`, `writeTourCompletedAt(...)` (give the last two the argument their existing tests give them). Assert the raw file has no own `defaultAnalysisModel` key and no `defaultAnalysisModelChosen` key; reset the cache, read, assert `defaultAnalysisModel === null`.
  - **S2, six writers, a model chosen.** `writeUserSettings({ defaultAnalysisModel: 'gemma3:12b' })`, then each of the other five writers: the raw file still holds `gemma3:12b` and `defaultAnalysisModelChosen: true`.
  - **S3, the read table.** One case per row of "Rule 3", the engine column included: write the bytes, read, assert the in-memory value, and assert the file's bytes are unchanged by the read. Write each fixture stamped (`"schemaVersion": 2`) and without a `sidecarUrl` key, so plan 299's read-time migration has nothing to rewrite.
  - **S4, the file another build leaves under engine `local`.** Write `{ "defaultAnalysisModel": "qwen3.5:4b", "schemaVersion": 2, "displayName": "Scratch" }`. Read. `defaultAnalysisModel === null`, `displayName === 'Scratch'`, and with `OLLAMA_MODEL=some:tag`, `getResolvedOllamaModel() === 'some:tag'`.
  - **S4g, the same file under engine `gemini`.** Add `"analysisEngine": "gemini"`. Read. `defaultAnalysisModel === 'qwen3.5:4b'`. Then `writeUserSettings({ analysisEngine: 'local' })`, reset, read: still `'qwen3.5:4b'`, and the raw file holds the marker (switching to Local keeps the choice).
  - **S4o, the same file under engine `openai`.** `defaultAnalysisModel === 'qwen3.5:4b'`.
  - **S5, clearing.** After a chosen model, `writeUserSettings({ defaultAnalysisModel: null })`: the returned value is `null` and the raw file has neither key.
  - **S6, the marker stays out of memory.** After choosing a model, `getCachedUserSettings()` has no `defaultAnalysisModelChosen` key.
  - **S7, the fixture helper:** `settingsFile()` output has no own `defaultAnalysisModel` key; `settingsFile({ defaultAnalysisModel: 'gemma3:12b' })` has the model and the marker.
  - `server/src/routes/user-settings.test.ts`:
    - a fresh `GET` returns `defaultAnalysisModel: null`;
    - `PUT { defaultAnalysisModel: null }` under engine `local` → 200;
    - `PUT { defaultAnalysisModel: '' }` → 400 and the file unchanged;
    - `PUT { defaultAnalysisModel: 'qwen3.5:4b' }` → the response and the next `GET` hold `qwen3.5:4b`;
    - no response has a `defaultAnalysisModelChosen` key;
    - **titled "a stale pre-upgrade tab that sends the factory model on a save is stored as a pick (known limit, owner decision 4 on #5127)":** on a file with nothing chosen, `PUT { displayName: 'x', defaultAnalysisModel: 'qwen3.5:4b', analysisEngine: 'local' }` → the response holds `qwen3.5:4b` and the raw file holds the marker;
    - on a file hand-written as `{ "analysisEngine": "gemini", "defaultAnalysisModel": "qwen3.5:4b" }`, `GET` returns `defaultAnalysisModel: 'qwen3.5:4b'`;
    - under engine `openai` with an endpoint model saved, `PUT { defaultAnalysisModel: null }` → 400 with an issue on `defaultAnalysisModel`, file unchanged;
    - with nothing chosen, `PUT { analysisEngine: 'openai' }` → the same 400;
    - on a file hand-written as engine `openai` with no model, `PUT { displayName: 'x' }` → 200.
  - `server/src/analyzer/select-analyzer-endpoint-id.test.ts`: engine `openai` with `defaultAnalysisModel: null` and no request model throws `AnalyzerEndpointMissingError` with reason `none-chosen`; with a request model that names a saved endpoint it does not throw; engine `openai` with `defaultAnalysisModel: 'qwen3.5:4b'` still throws `not-an-endpoint`; engine `local` with `null` and `OLLAMA_MODEL=some:tag` selects `some:tag`.
  - `server/src/analyzer/preflight.test.ts`: `preflightTargets(['phase0', 'phase1'], undefined, settings)` with nothing chosen and `OLLAMA_MODEL=some:tag` returns `modelId: 'some:tag'` and a `source` that is not `'run-pick'` for both phases; under engine `openai` with `null` it **returns** (does not throw) a target with `modelId: ''`, and `runAnalyzerPreflight` on that target throws `none-chosen`.
  - `server/src/routes/analysis.endpoint-missing.test.ts` (its table at `:83` already drives both routes, `POST /api/manuscripts/:id/analysis` and `POST /api/manuscripts/:id/analysis/chapters`): for each route, with saved settings engine `openai` and no model, and a request that sends no model, the response is an SSE stream whose `error` frame carries code `analyzer-endpoint-missing`, and the stream ends. Seed the settings the way the file's existing cases do.
  - `server/src/routes/analysis.preflight.test.ts`: **titled "engine gemini with a saved local model and no request model never selects Gemini (owner decision 10 on #5127)":** settings read from a real file `{ "analysisEngine": "gemini", "defaultAnalysisModel": "qwen3.5:4b", "schemaVersion": 2 }` with a Gemini key set; `POST` the analysis route with no model; assert the run's selection is engine `local`, model `qwen3.5:4b` (from the first phase frame's reported engine and model, or from a spy on `selectAnalyzerForPhase`'s result, whichever that file already uses), and that no Gemini analyzer was constructed.
  - `server/src/routes/failure-taxonomy.test.ts`: a `none-chosen` error classifies as `analyzer-endpoint-missing` with the new remediation.
  - Existing tests that expect the string default from a fresh read or from `DEFAULT_USER_SETTINGS` are updated to `null`; a test that seeds `defaultAnalysisModel: ''` may keep doing so.
- **Mutations, each alone, with the test that must go red:**
  - restore the string default at `DEFAULT_USER_SETTINGS` → P1 and P6;
  - remove the `normalizeAnalysisModelChoice` call → S4 and S3's "`qwen3.5:4b`, no marker, `local`" row (P6 does not go red here: its file has no model key);
  - drop the marker condition from the rule → P7;
  - drop the engine condition from the rule → S4g, S4o, the `gemini` `GET` route test and the decision-10 route test;
  - stop `toDiskShape` writing the marker → P7;
  - stop `toDiskShape` deleting a `null` model → S1;
  - feed the normalised object into the write-back → S3's "bytes unchanged" assertion on the "`qwen3.5:4b`, no marker, `local`" row;
  - remove the `openai` check from the `PUT` handler → the two 400 route tests;
  - remove the throw at `analyzer/index.ts` → the `none-chosen` selection test;
  - make `engineDefaultModelId` throw `none-chosen` instead of returning `''` → the preflight "returns, does not throw" test and both `analysis.endpoint-missing.test.ts` cases (no `error` frame arrives);
  - remove the check from `assertAnalyzerTargetUsable` → the `runAnalyzerPreflight` half of the preflight test.
- **Acceptance:**
  - `npm --prefix server run test -- src/config/ollama-resolved src/workspace/user-settings src/routes/user-settings.test.ts src/analyzer src/routes/failure-taxonomy.test.ts src/routes/analysis.endpoint-missing.test.ts src/routes/analysis.preflight.test.ts` passes.
  - `git grep -n "it.fails" -- server/src/config/ollama-resolved.precedence.test.ts` returns nothing.
  - `npm run test:server` passes once at this commit.
  - `npm run test:server-slow` passes once at this commit: `src/routes/setup-readiness.route.test.ts` covers the edited `setup-readiness.ts` and is excluded from `test:server` (`server/vitest.config.slow.ts:45-57`).
  - `npm run typecheck` and `npm run check:cycles` pass.
  - Each of the eleven mutations' failing output is pasted.
- **Key files:** `server/src/workspace/user-settings.ts`, `server/src/workspace/user-settings.test.ts`, `server/src/config/ollama-resolved.ts`, `server/src/config/ollama-resolved.precedence.test.ts`, `server/src/analyzer/errors.ts`, `server/src/analyzer/index.ts`, `server/src/analyzer/preflight.ts`, `server/src/analyzer/capabilities.ts`, `server/src/routes/failure-taxonomy.ts`, `server/src/routes/setup-readiness.ts`, `server/src/workspace/analyzer-endpoints.ts`, `server/src/routes/user-settings.ts`, and the test files named above.
- **NOT in scope:** reading or changing `schemaVersion`'s meaning; a file rewrite on read; `sidecarUrl`; `defaultTtsModelKeyExplicit`; wrapping the two un-tried `preflightTargets` calls in `routes/analysis.ts` (see "Findings made in passing", 8; since wrapped by #5202 / PR #5217); any frontend file.

### Task 8. Wording: the registry descriptions, `.env.example`, the wiki, release notes

*Benefit (user / technical):* the documented precedence matches the code (the issue's acceptance).

- **Background.** Three registry help texts describe the old order, and each is generated into `server/.env.example` by `npm run config:sync`: `analyzer.ollama.model` (`server/src/config/registry.ts:1113`: "the last-resort fallback. The Model Manager model picker takes precedence"), `analyzer.gemini.model` (`:1123`: "Gemini model used directly (engine=gemini)…"), and `analyzer.fallback.target` (`:1143`, generated at `server/.env.example:585`: its `"local"` clause reads "the saved Ollama model; when the saved default is an endpoint, OLLAMA_MODEL, else the Advanced Settings analyzer.ollama.model override, else the shipped default"). The hand-written block at `server/.env.example:21-28` says `OLLAMA_MODEL` "is only consulted as a last-resort fallback (no UI pick, no Ollama-shape default)". After Tasks 5-7 the order is: a model chosen in the picker, then the env var, then the Advanced Settings override, then the shipped default, for both the Ollama and the Gemini model; and an Ollama model named without a tag is resolved to the name Ollama reports. No test reads a knob's `help` today (`git grep -n "\.help" -- "server/src/config/*.test.ts"` prints nothing).
- **What:**
  - `registry.ts:1113` help: `Ollama model tag used for local analysis when no analysis model is chosen in Model Manager (the picker reads "Automatic"). OLLAMA_MODEL beats this setting; a model chosen in the picker beats both. A name without a tag (llama2, library/llama2) is used as the name Ollama reports (llama2:latest).` Rewrite the trailing comment at `:1115`: it cites "`.env.example` (line 23)" and `DEFAULT_USER_SETTINGS.defaultAnalysisModel`, both now wrong.
  - `registry.ts:1123` help: keep its text and change the opening sentence to `Gemini model used when the analyzer engine is Gemini and no Gemini model is chosen in Model Manager, and as the fallback when Analyzer fallback is gemini. GEMINI_MODEL beats this setting; a Gemini model chosen in the picker beats both for a Gemini run.`
  - `registry.ts:1143` help, the `"local"` clause only: `"local": the Ollama model a local run uses (the Ollama model chosen in Model Manager; when none is chosen, or the chosen model is not an Ollama model, OLLAMA_MODEL, else the Advanced Settings analyzer.ollama.model override, else the shipped default).`
  - Run `npm run config:sync`; commit the regenerated `server/.env.example`.
  - `server/.env.example:21-26`, hand-written: "Which Ollama model runs: a model chosen under Admin → Model Manager → Defaults for new books → Analysis model wins. While that picker reads "Automatic", OLLAMA_MODEL below is used, then the Advanced Settings "Ollama model" value, then the shipped default."
  - `src/components/model-settings-form.tsx`, the Ollama URL row's sublabel: replace "The Ollama model tag is whatever you pick above under "Analysis model"" with "The Ollama model is the one picked above under "Analysis model", or the server's default while that reads Automatic".
  - `docs/wiki/Model-Manager.md:60`: the "Analysis model" row says the default is Automatic and what Automatic resolves to.
  - `docs/release-notes-next.md` and `RELEASE_NOTES.md`: the entries under "Release notes" below.
  - This plan: `status: active` when the chain starts; Ship notes when it ships; the `docs/features/INDEX.md` entry kept in step.
- **Test:** new assertions in `server/src/config/registry.test.ts`, through `getKnob(key)!.help`: the help for `analyzer.ollama.model` does not contain `last-resort` and contains `llama2:latest`; the help for `analyzer.fallback.target` does not contain `the saved Ollama model;`; the help for `analyzer.gemini.model` contains `chosen in the picker`. `npm run config:check` already fails when the generated block and the registry disagree.
- **Mutation that must turn it red:** put the old `analyzer.ollama.model` help sentence back.
- **Acceptance:** `npm --prefix server run test -- src/config/registry.test.ts` passes; `npm run config:check` passes; `git grep -n "last-resort fallback" -- server/.env.example server/src/config/registry.ts` returns only the unrelated comment about `gemma-4-31b-it` (`registry.ts:1127`); `git grep -n "the saved Ollama model;" -- server/.env.example server/src/config/registry.ts` returns nothing; both release-notes files hold the new entries; `npm run verify:fast:branch` passes on the finished branch; the mutation's failing output is pasted.
- **Key files:** `server/src/config/registry.ts`, `server/src/config/registry.test.ts`, `server/.env.example`, `src/components/model-settings-form.tsx`, `docs/wiki/Model-Manager.md`, `docs/release-notes-next.md`, `RELEASE_NOTES.md`, `docs/features/INDEX.md`, this plan.
- **NOT in scope:** the on-box register (Task 9); CLAUDE.md.

### Task 9. Record the on-box acceptance that is owed

*Benefit (technical):* the one thing no test here can prove is on the register before the PR merges (CLAUDE.md, Before-shipping step 3).

- **Background.** The analysing view enables Start only when Ollama is reachable and the run's model is resident (`src/views/analysing.tsx:537`, `:569`, `:1692`), and it warms the model it expects (`:1484`). After this change that expected model, for a run with nothing chosen, is the server's `automaticAnalysisModel`, while the model actually run is resolved by the server when the request arrives. Unit tests pin each half against mocks. Only a real Ollama daemon can show that the gate warms the same model the run then uses. Two log lines look alike and only one is evidence: `[analysis] request received … model=…` is printed for every POST, including the stream middleware's subscribe POST, which never carries a body, so it prints `(saved/default)` on every run and rejoin whatever the browser did (`server/src/routes/analysis.ts:5314-5332`; `src/store/analysis-stream-middleware.ts:320-324`); `[analysis] start manuscript=… engine=… model=…` names the selection the run actually uses (`routes/analysis.ts:5695`). The register is `docs/testing/onbox-acceptance-register.md`; its styled live view is the hand-authored `docs/testing/onbox-acceptance-register-live-view.html`; the rules for adding a row are in the register's own "How this register works" and "Live view" sections.
- **What:**
  - Add one row to **Group B** ("Local Ollama analyzer only, no TTS sidecar"). Read the group's `<!-- next-id: … -->` marker at the moment you write the row, use that ID, and bump the marker in the same commit. Do not use an ID written in this plan or in the brief: another lane may have taken it. Copy the shape of the newest existing Group B row.
  - Row title: "The env and Advanced Settings analysis models reach a real run when nothing is chosen (#5127, plan 301)". Setup: a box with Ollama running and three models: `qwen3.5:4b`, one other tagged model (X below), and one created or pulled under a bare name (B below, so Ollama lists it as `B:latest`); no TTS sidecar needed; a Gemini key for criterion 6 only.
  - Criteria, each written so it can fail:
    1. `OLLAMA_MODEL=X` in `server/.env`, the Analysis model picker on Automatic. The picker reads `Automatic (X)`. On the analysing view of any small book the analyzer pill warms X and Start becomes enabled. With the browser's network panel open, click Start: **the POST that the click itself sends has no `model` key in its JSON body** (ignore the later body-less subscribe POST). The server log's `[analysis] start manuscript=…` line names `model="X"`, the phase chip names X after the first phase event, and `ollama ps` lists X. It fails if the Start POST carries a `model`, or if the `start` line names any other model. Do not use the `request received` line as evidence.
    2. Remove `OLLAMA_MODEL`, restart, set Advanced Settings → "Ollama model" to X and save. Without reloading the page, open the analysing view: the pill warms X, and a run's `start` line names X.
    3. With `OLLAMA_MODEL=X` back, pick "Qwen3.5 4B" in the picker and save. The Start POST carries `"model":"qwen3.5:4b"` and the `start` line names `qwen3.5:4b`.
    4. Choose Automatic again and save. The Start POST carries no `model` and the `start` line names X.
    5. Set `OLLAMA_MODEL=B` (the bare name) and restart. `ollama list` shows `B:latest`; note what `ollama ps` shows once it is loaded. The picker reads `Automatic (B:latest)`; the analysing view warms it, Start becomes enabled and the run completes its first phase (this is the check that `/api/chat` accepts `B:latest` and that `/api/ps` names the model in a form the gate matches). Repeat with `OLLAMA_MODEL=library/B`: the picker still reads `Automatic (B:latest)` and the run starts the same way. Advanced Settings → "Ollama model" shows whatever was typed there, unchanged.
    6. With a Gemini key: set the Analyzer engine to Gemini with the picker on Automatic. The picker names the `GEMINI_MODEL` model and a run's `start` line names it with `engine=gemini`. Pick a different Gemini model, save, and start script review on one chapter: the review runs on the picked model. Then pick "Qwen3.5 4B" while the engine stays on Gemini, save, and start an analysis: the `start` line says `engine=local model="qwen3.5:4b"` and nothing is sent to Gemini.
  - Mirror the row in the live view HTML, in Group B, copying the markup of the newest Group B row there. Bump Group B's count in "At a glance" and the owed total in the markdown, then run `npm run register:build` and `npm run stamp:publish-token`.
  - There is no per-feature run sheet for this plan: the criteria live in the row. Name this plan in the row's pointer to its criteria.
  - **If `main` is merged into the branch after this task** (a conflict in the register is likely, since other lanes add rows): keep both sides' rows; if another lane's row now has this row's ID, take a new ID from the group's marker as it stands after the merge and update the row in both files; then re-run `npm run register:build`, `npm run check:onbox-register` and `npm run stamp:publish-token` and commit the result. Put this paragraph in the PR body so whoever merges `main` later sees it.
- **Acceptance:** `npm run check:onbox-register` passes; `npm run register:build` leaves `git status` clean when run a second time; `git diff --stat` for this commit shows exactly the register, the live view, and (if `stamp:publish-token` writes one) its token file; the PR body states that the live view must be published by the session that owns the PR, following `docs/testing/onbox-acceptance-register-publishing.md`, and that this task did not publish it.
- **Key files:** `docs/testing/onbox-acceptance-register.md`, `docs/testing/onbox-acceptance-register-live-view.html`.
- **NOT in scope:** publishing the live view; running the acceptance; any code.

## Test plan

### Automated coverage

- Vitest server `server/src/config/ollama-resolved.precedence.test.ts`: P1-P7.
- Vitest server `server/src/config/ollama-resolved.test.ts`: `getAutomaticAnalysisModel`, N1-N5, G1-G3, G7.
- Vitest server `server/src/analyzer/ollama-tag.test.ts`: the `canonicalOllamaModel` table; the `config.test.ts` and `ollama.test.ts` pins of Task 5.
- Vitest server `select-analyzer.test.ts`, `select-analyzer.fallback-target.test.ts`, `select-analyzer-endpoint-id.test.ts`, `preflight.test.ts`: G4-G6, G8-G10, the `none-chosen` refusal, "returns, does not throw", the source stamp for a run with no model.
- Vitest server `server/src/workspace/user-settings.test.ts`: S1-S7, S4g, S4o.
- Vitest server `server/src/routes/user-settings.test.ts`: `null` round-trip, 400 on an empty string, `automaticAnalysisModel`, no marker in a response, the stale-tab case, the engine-`gemini` file, the three `openai` cases.
- Vitest server `analysis.endpoint-missing.test.ts` and `analysis.preflight.test.ts`: the coded SSE `error` frame on both routes; the decision-10 route test.
- Vitest frontend: the helpers; the `ui.selectedModel` seed; the quiet refresh and the key deletion in the account slice; "no model sent" for the analysis request (at the route), a blank phase and script review; the residency gate on the automatic model; the refresh on view open and after a config write; the extra select option; both pickers; the mock.
- Playwright: one case in `e2e/model-manager-dual-model.spec.ts`.
- Not covered by an automated test: a real build without this change reading and rewriting the file (S4 pins this build's side; step 6 below checks the other), and a real Ollama run (Task 9's row).

### Manual acceptance walkthrough

Run in the PR; results go in the PR body. It needs no Ollama, GPU or sidecar and starts no analysis: Start is disabled without a reachable Ollama holding the run's model, so a run is the on-box row's job. Every server here runs with `USER_SETTINGS_FILE` pointing at one scratch file, and the real file's sha256 is taken before step 1 and after step 6.

New build: `npm run dev` in the implementation worktree, with `OLLAMA_MODEL=some:tag` in its `server/.env`.

1. Start with the scratch file holding `{"defaultAnalysisModel":"qwen3.5:4b","displayName":"Scratch","schemaVersion":2,"lastSeenAppVersion":"<the version in package.json>"}`. (Without `lastSeenAppVersion` the boot upgrade coordinator writes the file first, `server/src/workspace/upgrade-coordinator.ts:187-192`.) `GET /api/user/settings` returns `defaultAnalysisModel: null` and `automaticAnalysisModel: "some:tag"`. The scratch file still holds `"defaultAnalysisModel": "qwen3.5:4b"` and no `defaultAnalysisModelChosen`.
2. Open Model Manager: the Analysis model picker reads `Automatic (some:tag)`.
3. Open the analysing view of any imported book. The network panel shows one `GET /api/user/settings` as the view opens. The phase chips name `some:tag` (Start stays disabled; that is expected here).
4. In the picker choose "Qwen3.5 4B", Save. The network panel's `PUT` body holds `defaultAnalysisModel` and no `analysisEngine`. The file holds `"defaultAnalysisModel": "qwen3.5:4b"` and `"defaultAnalysisModelChosen": true`, and `GET /api/user/settings` returns `defaultAnalysisModel: "qwen3.5:4b"`. Restart the server: the picker still shows Qwen3.5 4B.
5. Choose the Automatic option, Save. The file has neither key; the picker reads `Automatic (some:tag)`. Set the Analyzer engine to "OpenAI-compatible endpoint": the Automatic option disappears, the "Pick an endpoint model" line shows, and Save does nothing. Set the engine back to Local.
6. Stop the server. Replace the scratch file with `{"analysisEngine":"gemini","defaultAnalysisModel":"qwen3.5:4b","displayName":"Scratch","schemaVersion":2,"lastSeenAppVersion":"<version>"}` and start again. `GET /api/user/settings` returns `defaultAnalysisModel: "qwen3.5:4b"`; the picker shows Qwen3.5 4B with the engine on Gemini. Set the engine to Local and Save: the picker still shows Qwen3.5 4B and the file now holds the marker.
7. A build without this change. With the picker on "Qwen3.5 4B" and the engine on Local, stop the new server. Create a detached worktree at the commit `main` was at before this PR (`git worktree add --detach ../wt-5127-older <that commit>`), never the primary checkout. Junction `node_modules` and `server/node_modules` into it, give it its own `PORT`, `LOCAL_TTS_PORT` and a scratch `WORKSPACE_DIR` in `server/.env`, set `DISABLE_AUTOSTART_SIDECAR=1`, and the same `USER_SETTINGS_FILE`. Start its server.
   - `GET /api/user/settings` there returns `displayName: "Scratch"`.
   - `PUT /api/user/settings` there with `{"displayName":"Scratch 2"}`. The file now holds `"defaultAnalysisModel": "qwen3.5:4b"` and no `defaultAnalysisModelChosen`.
   - Stop it, start the new build. The picker reads `Automatic (some:tag)` and `displayName` is `Scratch 2`. This is the accepted loss of a deliberate factory pick.
   - Remove the detached worktree.

### On-box acceptance

**One row is owed, in Group B (real Ollama, no TTS sidecar). Task 9 adds it.** What only hardware can show: with nothing chosen, the analysing view warms the model the server will actually run, Start becomes enabled, and the run uses that model, for an env value, for an Advanced Settings value saved without a reload, and for a model named without a tag; plus the Gemini rules with a real key. The row does not block the merge; recording it does.

## Release notes

`docs/release-notes-next.md` (technical):

> - **`OLLAMA_MODEL`, `GEMINI_MODEL` and the Advanced Settings analysis models now apply when no analysis model is chosen** (#5127, PR #NNNN). `defaultAnalysisModel` is nullable: `GET /api/user/settings` returns `null` until a model is picked, plus a read-only `automaticAnalysisModel` (what `null` resolves to for the saved engine; absent for the OpenAI-compatible engine). `PUT` accepts `null` to clear the choice; an empty string is a 400, and so is `null` under the OpenAI-compatible engine. Order, for the Ollama tag and for the Gemini model alike: a chosen model, then the env var, then the Advanced Settings override, then the shipped default. With nothing chosen the browser sends no `model` on a run and the server resolves it when the request arrives. Before, the factory `qwen3.5:4b` filled the field on every read and shadowed `OLLAMA_MODEL` and the override, the UI sent it as a per-run pick, and a picked Gemini model was ignored by runs that sent no model. A settings file holding `qwen3.5:4b` from before this change is read as "not chosen" when the analyzer engine is Local; pick the model again in Model Manager to pin it against `OLLAMA_MODEL`. Under the Gemini or OpenAI-compatible engine that file's model stays chosen and its runs keep going to local Ollama, now also for requests that send no model (those went to Gemini before). An `OLLAMA_MODEL` or Advanced Settings Ollama model without a tag (`llama2`, `library/llama2`) now resolves as the name Ollama reports (`llama2:latest`). The Model Manager form sends the analysis model and the analyzer engine only when you changed them. `null` is never written to the settings file, so other builds sharing it keep reading it; a chosen model is written with a disk-only `defaultAnalysisModelChosen` key. Known limits: a deliberate pick of `qwen3.5:4b` under the Local engine is forgotten when a build without this change rewrites the shared settings file; a browser tab left open across the upgrade pins `qwen3.5:4b` on its next Model Manager save until it is reloaded.

`RELEASE_NOTES.md` (user-facing):

> - **The Analysis model can be left on Automatic.** Automatic uses your server's configured model and tells you which one that is. Pick a model yourself and Castwright uses exactly that one.

## Out of scope

- **A chosen model is still sent with a UI run and stamped `run-pick`.** Decision 1 covers "nothing chosen" only. Not part of this plan; its own issue if wanted.
- A chosen `defaultAnalysisModel`, a per-run pick or a per-phase model without a colon: the grammar reads it as a Gemini id and it stays one.
- The `analyzer.personaGeneration.localModel` knob's bare tags.
- Engine `local` with a chosen Gemini id on a request with no model (it stays local), and the fallback target's Gemini model.
- Broadcasting account settings to other tabs.
- A sign on the Advanced Settings model rows that a chosen model is overriding them.
- Removing a stale `qwen3.5:4b` from the file on read.
- `schemaVersion`, `sidecarUrl`, and anything else in plan 299.
- Treating `gemini-3.1-flash-lite` (the pre-`v1.14.0` factory value) as not chosen.
- Cloud escalation's and the eval tool's Gemini model.
- The override badge's wording.

## Open questions

None for the owner from rounds 1 to 4. Three choices this revision made on its own are new and are the ones most worth a look (the first three under "Choices this plan makes that the owner can still overrule"): a no-model request under engine `gemini` with a chosen local tag now runs locally; the fallback target keeps the knob's Gemini model; switching the engine to Local keeps a model chosen under another engine.

What else is unsettled is factual: the items under "Not verified".

## Findings made in passing

Reported, not fixed here unless a task says so.

1. The UI sends the factory model as a per-run pick on every ordinary analysis (layer 2). Fixed by Task 2.
2. Engine `gemini` ignored the picked model on runs that sent none (layer 3). Fixed by Task 6.
3. `setDefaultAnalysisModel` (`src/store/account-slice.ts:186-188`) has no caller. Removed in Task 2.
4. `server/src/config/registry.ts:1115` cites "`server/.env.example` (line 23)" for the `OLLAMA_MODEL` line; it is at `:28` and `:582`. Rewritten in Task 8.
5. The OpenAPI description of `defaultAnalysisModel` (`openapi.yaml:6406`) calls it "seed-only" and cites `MODEL_OPTIONS`. Rewritten in Task 2.
6. An `OLLAMA_MODEL` with no colon is classified as a Gemini id by the shared model-id rule. Fixed by Task 5. A colon-less model typed into the picker field, a per-run pick or a phase model is still read as Gemini; not fixed, no issue filed.
7. Account settings are never refreshed by a config write, so the read-only effective fields already on that response (`ollamaUrl`, the phase models, the min-lag value) go stale after an Advanced Settings save today. Task 2's quiet refresh fixes that as a side effect; declare it in the PR body.
8. **Both analysis routes call `preflightTargets` outside any `try`, after the SSE headers are flushed** (`server/src/routes/analysis.ts:5528-5530`, `:9395-9397`). Any throw from it or from `resolvePreflightDigests`' argument drops the stream with no coded frame and leaves the keep-alive timer running. This plan keeps its own refusal out of that call; it does not wrap the calls. No current thrower is known (an unknown config key in `resolvePhaseModelSelection` would be one). Not fixed by this plan. Update: filed as #5202 and wrapped by PR #5217, which logs the throw (`console.error('[analysis] preflight read failed', e)` / `[analysis-subset]`) and sends a coded frame through `analyzerSelectionErrorEvent`; `preflightTargets` still does not throw for `none-chosen`.
9. With engine `gemini` and a saved local tag, a request with no model goes to Gemini today while every UI run for the same settings goes local; the stream middleware's body-less subscribe POST is such a request when no job is live. Fixed by Task 6.
10. The mock's `mockPutUserSettings` drops a saved `analysisEngine` (`src/lib/api.ts:8165`). Fixed by Task 3.
11. `Object.assign(s, a.payload)` in the account slice cannot remove a key a later response omits. Fixed for `automaticAnalysisModel` by Task 2's helper; any other optional response field has the same hole and is not addressed.

## Not verified

1. That every release from `v1.14.0` on drops unknown keys and writes the factory model back. Observed on `c895a7a5` only.
2. Which frontend unit tests change when `ui.selectedModel` becomes nullable and the frontend default becomes `null`. Tasks 2 and 3 use the full `npm test` as acceptance.
3. Which e2e specs, if any, relied on the mock dropping a saved `analysisEngine`. Task 3 runs `npm run test:e2e` once.
4. Whether the residency-gate test (c) and the mount-refresh test (d) of Task 2 fit the existing `analysing.test.tsx` harness without new mocks.
5. Whether `src/routes/index.test.tsx`'s store factory accepts the `ui` and `account` overrides tests (a) and (a2) need.
6. Whether a visual baseline covers the Model Manager or the first-run Defaults step.
7. Whether a mock-mode settings test file exists for Task 3's mock test; the task gives the grep and a filename to create.
8. How `analysis.preflight.test.ts` observes a run's selection today; Task 7's decision-10 route test says to use whichever mechanism that file already has.
9. That `analyzer-endpoints.test.ts`'s classification of model-id fields still recognises the field once its zod type is nullable.
10. Every consumer of `AnalyzerEndpointMissingError.reason`. `git grep "not-an-endpoint"` over `server/src` and `src` found `errors.ts`, `index.ts`, `capabilities.ts` and `failure-taxonomy.ts` only.
11. That `DISABLE_AUTOSTART_SIDECAR=1` alone keeps the other build in walkthrough step 7 from touching a sidecar.
12. The exact shape of a Group B register row and of its live-view markup; Task 9 says to copy the newest one.
13. **The parts of plan 299 marked "Plan only" in the ordering table.** They were read from its plan doc; that code did not exist on 2026-12-04.
14. **Ollama, beyond what was confirmed on 0.40.5:** the name `/api/ps` reports for a model created under a bare name; that `/api/chat` accepts `x:latest` for it; that `library/x` and `registry.ollama.ai/library/x` name the same model as `x` in every API call; digest references. The on-box row's criterion 5 checks the first three.
15. That no caller compares the resolved Ollama model with a saved string by plain equality. The per-model maps named in the design were read; the call sites of `getResolvedOllamaModel()` were listed, not each read to the end.
16. That no code path besides the stream middleware's subscribe POST sends an analysis or review request with no model under engine `gemini` today. This matters only for how much Task 6's local-run rule changes in practice.
17. This revision has not had an `assumption-checker` pass of its own.

## Ship notes

(Filled in when status flips to `stable`.)
