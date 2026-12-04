---
status: draft
shipped: null
owner: null
---

# Analysis model precedence: "not chosen" becomes a value `defaultAnalysisModel` can hold (#5127)

> Status: draft, revision 3 (design for #5127; all three rounds of owner decisions of 2026-12-04 and the adversarial review applied; no code yet)
> Key files: `server/src/config/ollama-resolved.ts`, `server/src/workspace/user-settings.ts`, `server/src/routes/user-settings.ts`, `server/src/analyzer/index.ts`, `server/src/analyzer/preflight.ts`, `server/src/config/registry.ts`, `openapi.yaml`, `src/lib/api-types.ts` (generated), `src/lib/models.ts`, `src/lib/account-defaults.ts`, `src/store/ui-slice.ts`, `src/store/config-slice.ts`, `src/views/analysing.tsx`, `src/components/model-settings-form.tsx`, `src/components/setup/step-defaults.tsx`, `src/lib/api.ts` (mock), `server/.env.example`
> URL surface: Admin → Model Manager → Defaults for new books → "Analysis model"; the first-run Defaults step; the analysing view
> OpenAPI ops: `GET /api/user/settings`, `PUT /api/user/settings`

Issue: #5127. Found while planning #2639 (`docs/features/299-nullable-sidecar-url.md`).

All `file:line` citations are against `origin/main` at `c895a7a5`, which is before plan 299 (#2639). This chain runs only after plan 299 has merged (round 3 decision 8), and plan 299 rewrites parts of `server/src/workspace/user-settings.ts`, `server/src/routes/user-settings.ts`, `src/components/model-settings-form.tsx` and their tests. So every line number in those files will have moved: an implementer finds each site by the symbol or text named beside the citation. "Ordering with plan 299" lists what a brief must re-check.

## Owner decisions (2026-12-04), binding

**Round 1 (issue comment "Owner decision").**

1. No analysis model chosen in the Account view: `OLLAMA_MODEL` wins, then the `analyzer.ollama.model` Advanced Settings override, then the registry default. The factory `defaultAnalysisModel` counts as not chosen.
2. A model chosen in the Account view beats both.

("Account view" is the issue's name for the "Analysis model" picker, which today lives in Admin → Model Manager.)

**Round 2 (issue comment "Owner decisions on draft plan 301", after the adversarial review), quoted.**

> 1. **Nothing chosen, no per-run pick:** a UI-started run sends **no** `model`; the server resolves it at run time. The automatic model the browser knows is for display and the residency check only.
> 2. **Custom endpoint engine (`openai`):** the Automatic option is **not offered**. Automatic exists only for the local and Gemini engines.
> 3. **Disk-only marker key** (`defaultAnalysisModelChosen`) is accepted. Known loss: an older build that rewrites the file drops it.
> 4. **Stale tab** that sends the factory model on a save after the upgrade: accepted as a pick. Documented as a known limit.
> 5. **First-run Defaults step** preselects Automatic.
> 6. **Gemini gets the same two rules, in the same plan:** a picked Gemini model beats `GEMINI_MODEL`; with nothing picked, `GEMINI_MODEL` wins. Covers the runs that send no model (script review with an empty model, a blank phase in a split).

**Round 3 (issue comment "Owner decisions, round 3"), quoted.** Plan PR: #5157.

> 7. **Cross-tab:** the Model Manager form sends `defaultAnalysisModel` only when the user changed the picker.
> 8. **Ordering:** the #5127 chain is decomposed only after the #2639 PR (chain #5135 to #5143) merges.
> 9. **Colon-less tag** (`OLLAMA_MODEL=llama2` read as a Gemini id by the browser): fixed in plan 301, by the server normalising a colon-less `OLLAMA_MODEL` or `analyzer.ollama.model` value to `<tag>:latest` everywhere it resolves the model.

## The bug, observed

Run on 2026-12-04 at `c895a7a5`, with `USER_SETTINGS_FILE` pointing at a scratch file, by a throwaway Vitest test (not committed) that printed what `getResolvedOllamaModel()` returned:

```
cold cache, OLLAMA_MODEL=some:tag -> some:tag
cache seeded with DEFAULT_USER_SETTINGS, OLLAMA_MODEL=some:tag -> qwen3.5:4b
after readUserSettings() of {displayName}, defaultAnalysisModel = qwen3.5:4b , resolver -> qwen3.5:4b
after readUserSettings() with no file, resolver -> qwen3.5:4b
defaults + override analyzer.ollama.model=override:tag, no env -> qwen3.5:4b
```

So once settings are loaded, `OLLAMA_MODEL` and the `analyzer.ollama.model` override are unreachable for a user who never picked a model.

Three more facts were observed the same way, because the design rests on them:

- A writer on current `main` (an "older build" once this ships) drops a key its schema does not know and writes the factory model back: a file `{displayName, defaultAnalysisModelChosen: true, schemaVersion: 2}` came back from `writeSetupCompletedAt` with `defaultAnalysisModel: "qwen3.5:4b"`, `schemaVersion: 2`, and no `defaultAnalysisModelChosen`.
- Current `main` reading a file with `"defaultAnalysisModel": null` loses the whole file to defaults (`displayName` came back as `Castwright`). So `null` must never be written to disk.
- Under zod 4 a `.nullable()` field under `.partial()` keeps `null`, rejects `''`, and leaves an omitted key out.

## The problem, in the code

**Layer 1: the server resolver.** `getResolvedOllamaModel` (`server/src/config/ollama-resolved.ts:42-55`) returns the cached `defaultAnalysisModel` when it looks like an Ollama tag (contains `:` and is not an endpoint id), and only otherwise resolves the `analyzer.ollama.model` knob (env `OLLAMA_MODEL`, then the saved override, then the registry default). The field is a required non-empty string (`server/src/workspace/user-settings.ts:293`) whose factory value is `'qwen3.5:4b'` (`:477`), and every read fills missing keys from the defaults before parsing (`deriveSettingsFromRaw`, `:1202-1216`). So the field always holds a tag.

**Layer 2: the frontend sends the factory model on every run.** `ui.selectedModel` starts as `DEFAULT_MODEL` (`src/store/ui-slice.ts:221`; `src/lib/models.ts:107`) and is re-seeded from `account.defaultAnalysisModel` when settings load or save (`applyAccountDefaults`, `src/store/ui-slice.ts:597-607`, wired at `:619-624`). The analysing view sends it as the request's `model` unless a per-phase split is active (`src/views/analysing.tsx:458`, `:644`), and sends the account default for a blank phase (`:648`, `:652`); script review sends the account default (`src/views/manuscript.tsx:880`, `:974`). On the server a request `model` is a run pick that beats every saved setting and is stamped `source: 'run-pick'` (`resolvePhaseModelSelection`, `server/src/analyzer/select-analyzer.ts:95-106`, the stamp at `:103`). So for an ordinary analysis started from the UI the resolver is never reached. Fixing layer 1 alone would fix the health check, the model inventory, persona generation and the fallback target, and leave book analysis on the factory model.

**Layer 3: Gemini has the same hole, the other way round.** With engine `gemini` and no request model, `selectAnalyzer` uses the `analyzer.gemini.model` knob and never reads the picked model (`server/src/analyzer/index.ts:157`; `preflight.ts:30`). Round 2 decision 6 puts the same two rules on it.

## The design

### Storage: nullable field, absent key on disk, a disk-only marker

`defaultAnalysisModel` becomes `string | null` in memory and on the wire. `null` means nobody chose. On disk "not chosen" is an absent key, and a chosen model is written with a companion disk-only key, `defaultAnalysisModelChosen: true` (round 2 decision 3). A read turns the factory model without that key into "not chosen".

**What was weighed.**

| Option | What it is | Verdict |
|---|---|---|
| A. Plan 299's mechanism unchanged | Nullable field, `schemaVersion` stamp, and a reserved spelling so a deliberate factory choice is stored differently from what an older build writes back | Does not fit. A URL has a second spelling of the same address (`http://localhost:9000/`). A model tag does not: the tag is compared by equality in the curated catalog, the keep-alive and capability maps, the Ollama health check and the pickers. |
| B. Compare with the factory value at read time, nothing else | The resolver treats `qwen3.5:4b` as "not chosen" | A user who deliberately picks the factory model while `OLLAMA_MODEL` names another gets the env model. That breaks round 1 decision 2. It also leaves the frontend unable to show or return to "not chosen". |
| C. A flag only (like `defaultTtsModelKeyExplicit`), field stays a string | "Chosen" is `flag || value differs from factory` | The in-memory field still holds a factory value that is not a choice, so the next reader can repeat this bug. The wire still needs a "not chosen" value. |
| D. Nullable field + factory comparison on read + a disk-only marker (chosen) | Below | Type-checked "not chosen" for every reader; other builds' rewrites are harmless by construction; a deliberate factory pick is storable. |

**Why no `schemaVersion`.** Plan 299 uses the stamp to give old and new files different rules. Here one rule covers both: the factory model without the marker is "not chosen", whatever the stamp says.

### Runs: the browser sends no model unless there is something to send

Round 2 decision 1. `ui.selectedModel` becomes `string | null`. `null` means "no per-run pick and no chosen model": every request built from it carries no `model`, and the server resolves at run time. It is seeded from `account.defaultAnalysisModel` (a string or `null`), never from the automatic model.

| State | `ui.selectedModel` | Request `model` | Server source stamp |
|---|---|---|---|
| nothing chosen, no per-run pick | `null` | absent | not `run-pick` (`modelId: null`, `source: 'default'`, `select-analyzer.ts:105`; preflight reports it as `settings`, `preflight.ts:50`) |
| a model chosen in the picker, no per-run pick | that model | that model | `run-pick`, as today |
| a per-run pick | the pick | the pick | `run-pick`, as today |

A chosen model is still sent, as today; changing that is out of scope (see "Out of scope").

**Display and the Start gate** use a separate value: the model in effect, `selectedModel || account.automaticAnalysisModel || FALLBACK_ANALYSIS_MODEL`. The server reports `automaticAnalysisModel` in the settings response: what "not chosen" resolves to for the saved engine. It is never sent on a request and never put in a picker's value.

**What refreshes the automatic model.** Account settings are fetched once per app boot (`src/components/layout.tsx:636-639`), and an Advanced Settings save goes through `/api/config` (`src/store/config-slice.ts:46-76`), which does not touch the account slice. So the four config write thunks (`saveOverride`, `resetKnob`, `resetGroup`, `resetAllConfig`) dispatch `fetchAccountSettings()` after they succeed. That updates `account.automaticAnalysisModel` in the tab that saved.

**What can still be stale, and why it is safe.** Only the display and the residency gate, never the run:

- another tab's save (account actions are not broadcast, `src/store/broadcast-middleware.ts:168-192`);
- an env change followed by a server restart while the tab stays open;
- a tab that has not finished its boot fetch (it shows `FALLBACK_ANALYSIS_MODEL`).

In each case the run still uses the server's current answer, because no model is sent. The visible effect is a chip naming the old model until the first phase event arrives (the chip prefers the server-reported model, `src/components/analysing/phase-model-chip.tsx:94-99`), and a residency gate that warms or waits on the old model. A reload fixes it.

### Engine `openai`: no Automatic

Round 2 decision 2. There is no default endpoint, so "not chosen" has no meaning there.

- **Picker:** while the form's engine is `openai`, the Automatic option is not rendered. If the model is `null` under `openai` anyway, the select shows a disabled placeholder, "Choose an endpoint model", and Save is blocked with one inline line until a model is picked or the engine is changed.
- **Save:** a `PUT` that touches `defaultAnalysisModel` or `analysisEngine` and would leave engine `openai` with a `null` model answers 400 with an issue on `defaultAnalysisModel`. A `PUT` that touches neither key is not refused, so an unrelated save still works on a file that is already in that state.
- **If `null` is stored under `openai` anyway** (a hand-edited file, or a file whose stored model was the unmarked factory tag): `automaticAnalysisModel` is absent from the response, and a run with no model is refused before its first call with `AnalyzerEndpointMissingError`, new reason `none-chosen`: "The analyzer engine is OpenAI-compatible, but no endpoint model is chosen." Today the same file is refused as `not-an-endpoint` naming `qwen3.5:4b`.

### Gemini: the same two rules

Round 2 decision 6. With engine `gemini` and no request model, the model is: the picked model when it is a Gemini id (a string with no `:`), else the `analyzer.gemini.model` knob (`GEMINI_MODEL`, then the override, then the default). Applied at `analyzer/index.ts:157` and `preflight.ts:30`.

Not changed, because they are not "a Gemini run with no model": the fallback target (`analyzer/index.ts:270`; when the fallback is Gemini the primary is local or an endpoint, so the picked model is not a Gemini id), the cloud escalation analyzer (`routes/analysis.ts:3612`), the fallback label (`analyzer/fallback-target.ts:57`), and the offline eval tool (`analyzer/attribution-eval/run-eval-cli.ts:32`, `:95`; `run-eval.ts:270`).

Gemini needs no marker: no build fills in a Gemini model for an absent key since `v1.14.0`.

### A colon-less Ollama tag becomes `<tag>:latest`

Round 3 decision 9. The shared model-id rule reads any id without a `:` as a Gemini id (`server/src/analyzer/model-id.ts:24-27`, mirrored in `src/lib/model-id.ts`). So `OLLAMA_MODEL=llama2` reaches the browser as a model it classifies as cloud: no residency check, no warm, wrong chip. Ollama itself treats `llama2` and `llama2:latest` as one model.

**The rule.** When the server resolves the Ollama model from the knob, a value whose last path segment (the text after the final `/`) has no `:` gets `:latest` appended. Everything that reads the resolved model then sees a `:`-tagged id.

| Value in `OLLAMA_MODEL` or the `analyzer.ollama.model` override | Resolved as | Why |
|---|---|---|
| `llama2` | `llama2:latest` | bare name |
| `library/llama2` | `library/llama2:latest` | namespace, no tag |
| `hf.co/org/model` | `hf.co/org/model:latest` | host and path, no tag |
| `localhost:5000/ns/model` | `localhost:5000/ns/model:latest` | the `:` is a registry port, not a tag; the last segment has none |
| `qwen3.5:4b`, `llama2:latest`, `hf.co/org/model:Q4_K_M` | unchanged | already tagged |
| `llama2@sha256:abc…` | unchanged | the last segment already holds a `:`; a digest reference is passed through as typed |
| `openai:lab::m` (an endpoint id) | the registry default | unchanged existing rule (`ollama-resolved.ts:52-54`), applied before this one |
| surrounding spaces | trimmed first | |

**The single choke point** is `getAutomaticOllamaModel()` in `server/src/config/ollama-resolved.ts` (created by Task 4 from today's `:47-54`). It is the only place the `analyzer.ollama.model` knob is resolved for use: `git grep -n "analyzer\.ollama\.model" -- server/src ":!*.test.ts"` finds no other `getKnob`, `resolveKnob` or `configValue` call for that key (the other hits are the registry entry, comments, and the endpoint-id refusal list). `getResolvedOllamaModel()` and `getAutomaticAnalysisModel('local')` both go through it, so the run, `automaticAnalysisModel`, the health check's expected model (`routes/ollama-health.ts:165`), the inventory's `resolvedOllamaModel` (`routes/models-inventory.ts:539`, `:594`), persona generation's inherited model (`analyzer/voice-style.ts:116`), the fallback target (`analyzer/fallback-target.ts:48`) and every log line built from them get the tagged form.

**Why not in the config resolver or the registry.** `resolveKnob` (`server/src/config/resolver.ts:16-58`) is generic and also feeds `GET /api/config`. Normalising there would change what the Advanced Settings field shows and could write a value back that the user did not type.

**What the Advanced Settings field shows:** the typed value, `llama2`. Its help text says a name without a tag means its `:latest` tag (Task 8). The stored override is not rewritten.

**The per-model maps already agree.** The keep-alive map (`server/src/analyzer/ollama-settings.ts:56`, `:65`), the capability records (`capabilityRecordKey`, `server/src/analyzer/ollama-tag.ts:24-26`), the reasoning map (`entryForModelTag`, `ollama-tag.ts:14-20`), the installed-digest lookup (`ollama-digest.ts:18-19`) and the inventory's tag match (`routes/models-inventory.ts:134-137`) all compare through a normaliser that treats `x` and `x:latest` as one model. So an entry saved under `llama2` is still found for the resolved `llama2:latest`. Note the direction: `normalizeModelTag` strips `:latest` to make a map key; the new function adds it to make a model id. They do not conflict, and the new one must not be used as a map key.

**What Ollama reports.** The repo's own fixtures and comments treat `/api/tags` and `/api/ps` as listing a bare-pulled model with `:latest` (`server/src/analyzer/ollama-digest.test.ts:29-35`; `routes/models-inventory.ts:128-133`; `src/lib/models.ts:119-123`; `__fixtures__/ollama-tag-cases.json`). The browser's residency match already tolerates either form (`isOllamaModelResident`, `src/lib/models.ts:117-131`). Ollama's own documentation was not re-read for this plan; see "Not verified" and the on-box row.

**A chosen `defaultAnalysisModel` without a colon** can exist: it is what a Gemini model is (`gemini-3.6-flash`). By the same grammar a hand-typed `llama2` in that field is a Gemini id to the server and the browser alike, and it stays one. It is not normalised, because nothing can tell it from a Gemini model. The pickers cannot produce it for an Ollama model: their local options come from Ollama's tag list. The same holds for a per-run pick and the per-phase models. Out of scope here.

**Not touched:** the `analyzer.personaGeneration.localModel` knob (`analyzer/voice-style.ts:112-117`), which keeps a bare tag as typed and is only ever sent to Ollama.

## The new contract

1. **Type.** `defaultAnalysisModel: string | null` in the stored settings, in `UserSettings` (still under `required`, now `nullable: true`) and in `UserSettingsPatch` (`nullable: true`).
2. **Meaning.** `null`: nobody chose an analysis model. A string: that model was chosen in a picker, the factory model included.
3. **The Ollama tag** (`getResolvedOllamaModel`). Highest first:
   1. the chosen model, when it is a string shaped like an Ollama tag (contains `:` and is not an `openai:<endpoint>::<model>` id);
   2. `OLLAMA_MODEL`;
   3. the saved `analyzer.ollama.model` override;
   4. the registry default.

   Steps 2-4 are the knob's own chain (`resolveKnob`), unchanged, including the rule that an endpoint id found there falls back to the registry default (`ollama-resolved.ts:52-54`). The value they yield is given `:latest` when it has no tag ("A colon-less Ollama tag", above). A per-request `model` still beats all four.

   | Stored model | `OLLAMA_MODEL` | Override | Ollama tag |
   |---|---|---|---|
   | `null` | unset | unset | `qwen3.5:4b` (registry default) |
   | `null` | `some:tag` | unset | `some:tag` |
   | `null` | unset | `override:tag` | `override:tag` |
   | `null` | `some:tag` | `override:tag` | `some:tag` |
   | `gemma3:12b` (chosen) | `some:tag` | `override:tag` | `gemma3:12b` |
   | `qwen3.5:4b` (chosen deliberately) | `some:tag` | `override:tag` | `qwen3.5:4b` |
   | `openai:lab::m` (chosen endpoint) | `some:tag` | unset | `some:tag` (unchanged: an endpoint id is never an Ollama tag) |

4. **The Gemini model for a run with no request model:** the chosen model when it is a Gemini id, else the `analyzer.gemini.model` knob.
5. **New read-only response field `automaticAnalysisModel`** on `GET`/`PUT /api/user/settings`: what `null` resolves to for the saved `analysisEngine`, reported whether or not a model is chosen. Engine `local`: steps 2-4 of point 3. Engine `gemini`: the `analyzer.gemini.model` knob. Engine `openai`: the field is absent. It is NOT in `UserSettings.required`, so existing `UserSettings` literals in frontend tests keep compiling, like `resolvedTtsModelKey` (`openapi.yaml:6427`). It is never stored; a `PUT` that sends it is ignored like any unknown key.
6. **PUT.** `{ "defaultAnalysisModel": null }` clears the choice, except under engine `openai` (400, see above). A string is stored as sent and counts as chosen. An empty string is a 400 (`min(1)` is kept; the `ZodError` maps to 400 at `server/src/routes/user-settings.ts:231-233`). Omitting the key leaves the stored value alone (the `sentKeys` merge, `user-settings.ts:1540-1547`).
7. **Frontend values.** Two helpers in `src/lib/models.ts`, both using `||` so an empty string counts as absent:
   - `effectiveAnalysisModel(account)` = `account.defaultAnalysisModel || account.automaticAnalysisModel || FALLBACK_ANALYSIS_MODEL`: the saved default in effect (labels, reasoning rows, the quota warning).
   - `displayRunModel(selectedModel, account)` = `selectedModel || effectiveAnalysisModel(account)`: the model a run will most likely use (chips, pickers on the run path, the residency gate).

   Neither result is ever sent on a request.
8. **What does not change.** A per-run pick, the per-phase models and their env pins, how a model id maps to an engine, and that a chosen model is sent with a UI run.

## On-disk shape, and other builds sharing the file

**The settings file is shared by default.** It is one per user, `~/.castwright/user-settings.json`, read and written by every checkout's server unless `USER_SETTINGS_FILE` is set (`server/src/workspace/user-settings-path.ts:29-33`). So "a build without this change" is not only a rolled-back install: it is every sibling worktree on a branch that has not merged this, and on a development box those servers rewrite the file daily. The rules below are written for that.

**Rule 1: no writer writes `defaultAnalysisModel: null`.** "Not chosen" is the key being absent. A build without this change fails its whole-object parse on `null`, falls back to defaults for every setting, and its next write persists those defaults over the user's file (observed above).

**Rule 2: a chosen model is written with `defaultAnalysisModelChosen: true`; a not-chosen file has neither key.** The marker exists only on disk: not in the zod schema, not in memory, not in the API. The function all six writers pass their object through derives it from the model on every write.

**Rule 3: on read, before the defaults are merged in:**

| `defaultAnalysisModel` in the file | `defaultAnalysisModelChosen` | In memory |
|---|---|---|
| absent | any | `null` |
| not a string, or `''` | any | `null` |
| exactly `qwen3.5:4b` | not `true` | `null` (a build without this change, or a file from before it, filled it in) |
| exactly `qwen3.5:4b` | `true` | `'qwen3.5:4b'` (chosen) |
| any other string | any | that string (chosen) |

The read changes memory only. It does not rewrite the file: the next write by this build puts the file in the Rule 1-2 shape, and a stale `qwen3.5:4b` on disk harms nothing in the meantime.

**What each side does with the other's file.**

| File state | A build without this change reads it as | and then writes | This build reads that as |
|---|---|---|---|
| not chosen (key absent) | `qwen3.5:4b` (its default) | `qwen3.5:4b`, no marker | not chosen. Correct, with no rewrite needed. |
| chosen `gemma3:12b` + marker | `gemma3:12b` | `gemma3:12b`, marker dropped | chosen `gemma3:12b`. Correct. |
| chosen `qwen3.5:4b` + marker | `qwen3.5:4b` | `qwen3.5:4b`, marker dropped | not chosen. **The accepted loss.** |

That build's two raw write-backs (the stranded-backup restore, `user-settings.ts:1275`, and the legacy-migration write-back, `:1390`) copy file content unparsed, so they keep the marker. Only its six parsing writers drop it.

**The accepted loss, stated plainly.** A deliberate pick of the factory model is forgotten whenever a build without this change rewrites the file through a writer. On a box with sibling worktrees on older branches that will happen routinely, not rarely. It matters only while `OLLAMA_MODEL` or the `analyzer.ollama.model` override names a different model in the checkout you are running; otherwise "not chosen" resolves to the same `qwen3.5:4b`. A developer who wants `qwen3.5:4b` in a checkout whose `server/.env` sets `OLLAMA_MODEL` should remove that line rather than rely on the pick surviving. Nothing can close this without a second spelling of the tag (option A).

**Why the factory string is a fixed constant.** It is what builds before this change write for an absent key: `'qwen3.5:4b'`. Builds from this change on never write a model for an absent key, so the set of fill values never grows. If the shipped default changes later, this constant does not change. The marker is written for every chosen model, not only the factory one, because one unconditional rule is simpler than a comparison in the writer.

**Known limit: a stale tab** (round 2 decision 4). A browser tab loaded before the upgrade runs the old form, which sends `defaultAnalysisModel: "qwen3.5:4b"` on any Model Manager save. The new server stores that as a pick. Reloading the tab and choosing Automatic undoes it. Pinned by a route test whose title says so.

**Not covered.** Releases `v1.0.0` to `v1.13.0` shipped the factory value `gemini-3.1-flash-lite` (checked per tag). A file one of them wrote holds that string and is read as a chosen Gemini model, as it is today. Under round 2 decision 6 it now also beats `GEMINI_MODEL` on runs that send no model; UI runs already sent it.

## Ordering with plan 299 (#2639)

**Round 3 decision 8: this chain is decomposed only after the #2639 PR (tickets #5135 to #5143) has merged.** Every task below is written for the code as plan 299 leaves it. There is no "plan 301 first" path.

The two changes share no mechanism: this plan does not read, bump or interpret `schemaVersion`. They edit the same files, which is why they run one after the other.

Plan 299's code did not exist when this plan was written (its branch `fix/server-2639-nullable-sidecar-url` was not on the remote on 2026-12-04). The names below come from `docs/features/299-nullable-sidecar-url.md`, not from code. **Whoever writes the briefs re-checks each one against `main` after #2639 merges, and each task's first step repeats the check. If a check prints nothing, stop and report: do not guess a replacement.**

| What this plan relies on | Where plan 299 says it is | Check |
|---|---|---|
| `toDiskShape(merged)`: the one function all six settings writers pass their object through; it always returns a new object, deletes a `null` `sidecarUrl`, and sets `schemaVersion: 2` | its "On-disk shape", Rule 4; Tasks 1 and 3 | `git grep -n "function toDiskShape" -- server/src/workspace/user-settings.ts` |
| `user-settings.disk-shape.guard.test.ts`: fails when a writer writes without `toDiskShape` | its Task 1 | `git ls-files server/src/workspace/user-settings.disk-shape.guard.test.ts` |
| `settingsFile(overrides)`: the test helper that builds fixture files in the shape production writes; it spreads `DEFAULT_USER_SETTINGS`, drops a `null` `sidecarUrl`, adds `schemaVersion: 2` | its Global constraints; Task 3 | `git grep -n "settingsFile" -- server/src/workspace/user-settings.test.ts` |
| Every writer write carries `schemaVersion: 2`, and `envDerived` deletes `schemaVersion` from the response | its Rule 2; "The response" | `git grep -n "USER_SETTINGS_SCHEMA_VERSION" -- server/src` |
| The read-time migration chain in `deriveSettingsFromRaw` now also runs `migrateSidecarUrlChoice`, and its output feeds the write-back | its "Migration of existing files" | `git grep -n "migrateSidecarUrlChoice" -- server/src/workspace/user-settings.ts` |
| `explicitlySetKeys`, `wasKeyExplicitlySet` and the `explicitKeys` half of `deriveSettingsFromRaw` are gone | its Task 4 | `git grep -n "explicitKeys\|wasKeyExplicitlySet" -- server/src` prints nothing |
| `envDerived` returns `resolvedSidecarUrl`; the form's voice engine URL field shows an `Automatic (…)` hint and sends `null` when blank | its Tasks 5 and 6 | `git grep -n "resolvedSidecarUrl" -- server/src/routes/user-settings.ts src/components/model-settings-form.tsx` |

What follows from that for this plan:

- **`schemaVersion`.** This plan's read rule does not look at it. Raw-file assertions in this plan's tests must expect `schemaVersion: 2` to be present after any write and must not assert the whole file's content by equality.
- **The `settingsFile` helper would break Rule 1.** Once this plan makes the default model `null`, a helper that spreads `DEFAULT_USER_SETTINGS` writes `"defaultAnalysisModel": null` into fixture files. Task 7 extends it.
- **The read rule runs after plan 299's migrations and stays out of the write-back.** `normalizeAnalysisModelChoice` is applied to the object that is about to be merged with the defaults, not added to the migration chain whose output is written back.
- **The word "Automatic" is already on the page** for the voice engine URL. This plan's option uses the same word on purpose.

## Every reader of `defaultAnalysisModel`

Found with `git grep -n "defaultAnalysisModel"` over `server/src`, `src`, `apps`, `scripts`, `e2e` and `openapi.yaml` at `c895a7a5`. `apps/` (the Android companion), `scripts/` and `e2e/` have no reader of the field; `e2e/analyzer-endpoints.spec.ts:51-54` drives the picker by test id and keeps working.

**Server.**

| Reader | Today | After |
|---|---|---|
| `config/ollama-resolved.ts:42-46` `getResolvedOllamaModel` | prefers the field when tag-shaped | `null` skips to `OLLAMA_MODEL` → override → default. Callers need no change: `analyzer/index.ts:145`, `:278`; `analyzer/preflight.ts:31`; `analyzer/fallback-target.ts:48`; `analyzer/voice-style.ts:116`; `routes/models-inventory.ts:539`, `:594`; `routes/ollama-health.ts:165`, `:502`; `routes/setup-readiness.ts:174`. |
| `workspace/user-settings.ts:1458` `getCachedDefaultAnalysisModelIfSet` | raw cached value, `undefined` before the first read | also returns `null`; kept, comment rewritten |
| `analyzer/index.ts:120` `selectAnalyzer`, engine `openai` | `opts.model ?? settings.defaultAnalysisModel`, parsed as an endpoint id | `null` with no request model → refusal `none-chosen` |
| `analyzer/index.ts:137` `selectAnalyzer`, engine `local` | refuses a saved endpoint id | `null` is not an endpoint id: no refusal |
| `analyzer/index.ts:157` `selectAnalyzer`, engine `gemini` | never reads the field | reads it: a chosen Gemini id beats the knob |
| `analyzer/preflight.ts:29-30` `engineDefaultModelId` | `openai`: the field; `gemini`: the knob | `openai` + `null`: the same `none-chosen` refusal; `gemini`: the chosen Gemini id, else the knob |
| `routes/setup-readiness.ts:47` `defaultEndpointConfigured` | parses the field as an endpoint id | `null` → `false` |
| `workspace/analyzer-endpoints.ts:68`, `:78` endpoint-delete references | lists the field when it names the endpoint | type `string | null`; `null` names no endpoint |
| `routes/user-settings.ts:94-134` `envDerived`, and the `PUT` handler `:166-237` | spreads the stored value | returns `null` plus `automaticAnalysisModel`; refuses `null` under `openai` |

**Frontend.**

| Reader | Today | After |
|---|---|---|
| `store/ui-slice.ts:122`, `:221`, `:506-521`, `:597-607` | `selectedModel: string`, seeded from the field when truthy | `string | null`, seeded with the field as it is (`null` included) |
| `routes/index.tsx:699` | passes `ui.selectedModel` to the analysing view | passes `ui.selectedModel ?? undefined` |
| `views/analysing.tsx:430`, `:458`, `:473-477`, `:644-652`, `:1126`, `:1841` | sends `model`; falls back to the field for a blank phase; gates on `model ?? MODEL_OPTIONS[0].id` | sends `model` only when there is one; a blank phase sends the chosen model or nothing; display and gate use `displayRunModel` |
| `views/manuscript.tsx:880`, `:963`, `:974` | sends the field (or `''`) with script review | sends the chosen model or nothing; the quota warning uses `effectiveAnalysisModel` |
| `views/upload.tsx:40`, `:313`; `routes/index.tsx:1310`, `:1380` | pickers showing `ui.selectedModel` | show `displayRunModel` |
| `views/generation.tsx:451`, `:778-779`, `:1154-1155` | engine and card snapshot from `ui.selectedModel` | from `displayRunModel`; any request it builds sends `ui.selectedModel ?? undefined` |
| `hooks/use-local-analyzer-guard.tsx:79`, `:119` | guard target from `ui.selectedModel` | from `displayRunModel` |
| `components/analysing/phase-model-chip.tsx:72-73` | `ui.selectedModel || account.defaultAnalysisModel` | `displayRunModel` |
| `components/analysing/phase-model-swap.tsx:48` | `ui.selectedModel ?? ''`, used only when a pick is explicit | no change (already tolerates absence) |
| `components/analyzer-model-override-badge.tsx:20-27`, `:40` | compares the pick with the saved default; reset dispatches the saved default | compares with `effectiveAnalysisModel`; reset dispatches `account.defaultAnalysisModel` (`null` included) |
| `components/settings/analyzer-request-controls.tsx:23` | "current model" for the reasoning rows | `effectiveAnalysisModel` |
| `components/model-settings-form.tsx:146`, `:179`, `:222`, `:253`, `:287-292`, `:358` | picker value, dirty check, save payload, "both phases run on" label | Automatic option; sends the model only when the user changed it; label follows the local state |
| `components/setup/step-defaults.tsx:38`, `:56`, `:103`, `:171` | first-run picker; a pick saves at once | Automatic preselected (round 2 decision 5); picking it saves `null` |
| `components/settings/analyzer-endpoints-section.tsx:352` | writes a chosen endpoint model | unchanged |
| `lib/models.ts:107` `DEFAULT_MODEL` | the frontend default field | the literal `FALLBACK_ANALYSIS_MODEL` |
| `lib/account-defaults.ts:47` | `'qwen3.5:4b'` | `null` |
| `lib/api.ts:7605-7611`, `:8229`, `:8246`, `:8399` (mock) | in-memory copy seeded from the frontend defaults | `null`, an `automaticAnalysisModel` per engine, and the `openai` refusal |
| `store/account-slice.ts:186-188` `setDefaultAnalysisModel` | no caller | removed |
| `store/config-slice.ts:46-76` | four config write thunks | each refetches account settings after it succeeds |

## Choices this plan makes that the owner can still overrule

1. **A `PUT` that would leave engine `openai` with a `null` model is a 400,** rather than accepted and refused at run time only.
2. **`null` under `openai` is refused at run time with a new reason, `none-chosen`,** rather than reusing `not-an-endpoint` with a made-up model name.
3. **The Automatic option reads `Automatic (<model label>)`,** and plain `Automatic` while the form's unsaved engine differs from the saved one (the server's answer is for the saved engine).
4. **Choosing Automatic leaves the Analyzer engine setting alone.**
5. **The read does not rewrite the file** to remove a stale factory model.
6. **A chosen model is still sent with a UI run** and still stamped `run-pick` (out of scope, stated under "Out of scope").
7. **The override badge keeps its wording** ("overrides your saved default (X)") when X is the automatic model.
8. **`gemini-3.1-flash-lite` (the factory value before `v1.14.0`) stays a choice.**
9. **An on-box register row is added** (see "On-box acceptance").
10. **A colon-less tag is normalised by the last path segment,** so `localhost:5000/ns/model` gains `:latest` and `name@sha256:…` is left alone; and **the Advanced Settings field keeps showing the typed value.**
11. **The colon-less task sits at position 5,** right after the function it changes is created, and before the storage change.

## Benefit / Rationale

- **User:** `OLLAMA_MODEL`, `GEMINI_MODEL` and the Advanced Settings models work for someone who never picked a model, for book analysis as well as the background paths. Someone who picks a model gets that model whatever the env says. The picker says which model Automatic means.
- **Technical:** "not chosen" is a value the type forces every reader to handle, on the server and in the browser's run state. A run with nothing chosen is resolved by the server at run time, so the browser cannot run a stale answer.
- **Architectural:** the same wire shape as plan 299 (`null` plus a read-only resolved field), with no file-version coupling between the two.

## Architectural impact

- **New seams:** `getAutomaticOllamaModel()`, `getAutomaticAnalysisModel(engine)` and `getResolvedGeminiAnalysisModel()` in `config/ollama-resolved.ts`; `withLatestTag(model)` in `analyzer/ollama-tag.ts`; `normalizeAnalysisModelChoice(raw)` and `OLDER_BUILD_ANALYSIS_MODEL_FILL` in `workspace/user-settings.ts`; the marker step in the disk-shape function; `AnalyzerEndpointMissingError` reason `none-chosen`; response field `automaticAnalysisModel`; frontend helpers `effectiveAnalysisModel`, `displayRunModel`, `automaticOptionLabel`.
- **Invariants preserved:** OpenAPI stays the type source (`src/lib/api-types.ts` is regenerated, never hand-edited); the `server/src/gpu/` import rule is untouched; `config/ollama-resolved.ts` stays a leaf (`ollama-resolved.ts:1-18`); no direct env read is added (`direct-env-reader-guard`); the cloud-run no-probe rule on the analysing view is untouched.
- **Migration:** none on disk. The read rule covers old files.
- **Reversibility:** rolling back to the previous build is safe for the file (Rule 1); rolling forward again reads what that build wrote as "not chosen".

## Invariants to preserve

1. No writer write holds `defaultAnalysisModel: null`; "not chosen" on disk is an absent key.
2. Every writer write of a chosen model carries `defaultAnalysisModelChosen: true`; no writer write carries the marker without a string model.
3. `defaultAnalysisModelChosen` never appears in a settings object in memory or in an API response.
4. After a read, the in-memory `defaultAnalysisModel` is `null` or a non-empty string, and is `'qwen3.5:4b'` only when the file carried the marker or this process wrote it.
5. `getResolvedOllamaModel` never compares the stored model with a factory value.
6. `automaticAnalysisModel`, `effectiveAnalysisModel(...)` and `displayRunModel(...)` are never sent on a request and never stored.
7. A request carries `model` only when `ui.selectedModel` is a string; a blank phase and script review carry a model only when one is chosen.
8. The Automatic option is never rendered while the form's engine is `openai`.
9. `getAutomaticOllamaModel()` is the only place the `analyzer.ollama.model` knob is resolved for use, and it never returns an id without a `:`. `GET /api/config` and the stored override keep the typed value.
10. `withLatestTag` is never used as a map key; `normalizeModelTag` is never used to build a model id.

## Task breakdown

One branch, one PR: `fix/server-5127-analysis-model-precedence`, title `fix(server,frontend): let the env and Advanced Settings analysis models apply when none is chosen (#5127)`, body `Closes #5127`. Multi-scope, so review depth is `high`.

Each task is one commit: one change, its tests, and its mutation checks (apply the mutation, run the named test, paste the failing output into the task's report, restore, see green; the commit holds only the restored code). Tasks run in this order. Every commit leaves `npm run typecheck` green.

**Two intermediate states are not "behaves as before", and are stated here so nobody is surprised:**

- After Task 3 and before Task 7, the Automatic option can be selected by hand, and saving it against the real server answers 400 ("Invalid user settings"), because the server schema is still a required string. Mock mode is unaffected. Nothing preselects Automatic in that window, because the real server never returns `null` yet.
- After Task 2 and before Task 7, a run started before the boot settings fetch has landed sends no model instead of the literal `qwen3.5:4b`. The server then resolves the model itself, which is the intended end state.

### Global constraints (every task, every implementer and reviewer run)

- **The real settings file is never touched.** Before and after every run take the sha256 of the real `~/.castwright/user-settings.json` (PowerShell: `Get-FileHash $HOME\.castwright\user-settings.json -Algorithm SHA256`). The two must match; a mismatch fails the run and is reported.
- **Every manual server start sets `USER_SETTINGS_FILE`** to a scratch file first.
- **Tests** run under `server/src/test-setup.ts:16-19`, which points `USER_SETTINGS_FILE` at a temp file before any module loads; tests use `USER_SETTINGS_PATH` from the module and never build a home-directory path. A test that writes that file removes it in its own cleanup.
- **Plan 299 must be on `main`.** First step of every task: `git grep -n "function toDiskShape" -- server/src/workspace/user-settings.ts` prints a line. If it prints nothing, stop and report; do not start. "The disk-shape function" in this plan is `toDiskShape`. The other names this plan takes from plan 299 are in the table under "Ordering with plan 299"; a task that uses one re-runs that row's check.
- **Line numbers are from before plan 299** (`c895a7a5`). In `user-settings.ts`, `routes/user-settings.ts`, `model-settings-form.tsx` and their tests, find each site by the symbol or text named beside the citation.
- Server test command form: `npm --prefix server run test -- <path relative to server/>`. Frontend: `npm test -- <path>`.
- Work only in the implementation worktree. Do not edit the primary checkout.

### Task 1. The reproducing tests: one test per precedence tier

*Benefit (technical):* the bug is pinned by tests that fail for the stated reason before any code changes.

- **Background.** `getResolvedOllamaModel` (`server/src/config/ollama-resolved.ts:42-55`) returns the cached `defaultAnalysisModel` whenever it is tag-shaped. The settings cache always holds at least the factory `'qwen3.5:4b'` once warm (`server/src/workspace/user-settings.ts:477`, `:1202-1216`), so `OLLAMA_MODEL` and the `analyzer.ollama.model` override never apply. The existing tests in `server/src/config/ollama-resolved.test.ts` avoid the bug by resetting the cache or seeding `defaultAnalysisModel: ''`.
- **What:** a new file `server/src/config/ollama-resolved.precedence.test.ts`. No production code changes. An `afterEach` restores `OLLAMA_MODEL`, calls `_resetUserSettingsCache()`, and removes `USER_SETTINGS_PATH` if it exists. Seed the cache with `_setUserSettingsCacheForTest` (`user-settings.ts:2194`). Tests marked "fails today" use `it.fails(...)`: the body asserts the wanted behaviour and Vitest passes the test while it fails. Each `it.fails` body contains exactly one `expect`, as its last statement, so the only thing that can fail in it is that assertion or a setup error; the mutation check below tells the two apart.
  - P1 (fails today): cache seeded with `{ ...DEFAULT_USER_SETTINGS }`, `OLLAMA_MODEL=some:tag` → `some:tag`.
  - P2 (fails today): defaults plus `configOverrides: { 'analyzer.ollama.model': 'override:tag' }`, no env → `override:tag`.
  - P3 (fails today): defaults, env `some:tag` and the override `override:tag` → `some:tag`.
  - P4: defaults, no env, no override → the knob's registry default (`getKnob('analyzer.ollama.model')!.default`). **P4 cannot tell the two sources apart today:** the factory field and the registry default are both `qwen3.5:4b` (`user-settings.ts:477`, `registry.ts:1115`). It becomes a real check in Task 7, when the field is `null`.
  - P5: `defaultAnalysisModel: 'gemma3:12b'`, env and override both set → `gemma3:12b`.
  - P6 (fails today), through a real read: write `{ "displayName": "Scratch" }` to `USER_SETTINGS_PATH`, reset the cache, `await readUserSettings()`, `OLLAMA_MODEL=some:tag` → `some:tag`.
  - P7, the deliberate factory pick, through the real writer and a real re-read: `await writeUserSettings({ defaultAnalysisModel: 'qwen3.5:4b' })`, reset the cache, `await readUserSettings()`, `OLLAMA_MODEL=some:tag` → `qwen3.5:4b`. It passes today for the wrong reason and must still pass after Task 7; it catches a fix that only compares with the factory value.
- **Mutation check, for each of P1, P2, P3 and P6 separately:** change its `it.fails` to `it`, run the file, and paste the failure. Each paste must show an assertion failure with the received value `qwen3.5:4b`, not a thrown error. Restore `it.fails`.
- **Acceptance:**
  - `npm --prefix server run test -- src/config/ollama-resolved.precedence.test.ts` passes with 7 tests.
  - `git status` shows only the new test file, and no settings file is left at `USER_SETTINGS_PATH`.
  - Four pasted failures, each naming `qwen3.5:4b` as received.
- **Key files:** `server/src/config/ollama-resolved.precedence.test.ts` (new); read-only: `server/src/config/ollama-resolved.ts`, `server/src/config/ollama-resolved.test.ts`, `server/src/workspace/user-settings.ts`.
- **NOT in scope:** any production code; editing `ollama-resolved.test.ts`.

### Task 2. The wire contract, and a browser run that can carry no model

*Benefit (user / technical):* with nothing chosen and no per-run pick, a run sends no model and the server decides (round 2 decision 1). Display and the Start gate get their own value.

- **Background.** `ui.selectedModel` is a `string` (`src/store/ui-slice.ts:122`), starts as the literal `qwen3.5:4b` (`:221`), and is re-seeded from `account.defaultAnalysisModel` only when that is truthy (`:597-607`). `src/routes/index.tsx:699` passes it to the analysing view as `model`, which sends it on the analysis request (`src/views/analysing.tsx:458`, `:644`, `:1126`), falls back to the account default for a blank phase (`:648`, `:652`) and gates Start on that model being resident in Ollama (`:473-477`, `:530-531`). Script review sends the account default (`src/views/manuscript.tsx:880`, `:974`). The server treats any request `model` as a run pick that beats every saved setting (`server/src/analyzer/select-analyzer.ts:103`). Account settings are fetched once per boot (`src/components/layout.tsx:636-639`); an Advanced Settings save goes through `src/store/config-slice.ts:46-76` and never refreshes them. Against the server as it is today (which always returns a string model and no `automaticAnalysisModel`) this task changes one thing only: a run started before the boot fetch lands sends no model.
- **What:**
  - `openapi.yaml`: `UserSettings.defaultAnalysisModel` (`:6396-6402`) gets `nullable: true` and this description: "The analysis model chosen in the Analysis model picker, or null when none was chosen. Null means the server resolves the model at run time: for the local engine OLLAMA_MODEL, then the analyzer.ollama.model Advanced Settings override, then the shipped default; for the Gemini engine the analyzer.gemini.model knob. A chosen model beats those. Never null while analysisEngine is openai. See automaticAnalysisModel." New property `automaticAnalysisModel` (`type: string`, `readOnly: true`, NOT in `required`): "READ-ONLY. The model used when defaultAnalysisModel is null, for the saved analysisEngine. Reported whether or not a model is chosen; absent when analysisEngine is openai. For display and the residency check only: never sent on a request, never stored, ignored on PUT." `UserSettingsPatch.defaultAnalysisModel` (`:6885`) becomes `{ type: string, nullable: true }`. In the `ollamaUrl` description (`:6473-6474`) the last sentence becomes: "The Ollama model tag is the chosen `defaultAnalysisModel` when it has Ollama shape (contains ':'), otherwise the analyzer.ollama.model knob." Run `npm run openapi:types` and commit `src/lib/api-types.ts`.
  - `src/lib/account-defaults.ts`: add `export const FALLBACK_ANALYSIS_MODEL = 'qwen3.5:4b';` (comment: shown before settings load; never sent). Leave `FRONTEND_ACCOUNT_DEFAULTS.defaultAnalysisModel` as it is; Task 3 changes it.
  - `src/lib/models.ts`: `DEFAULT_MODEL = FALLBACK_ANALYSIS_MODEL` (`:107`). Add `effectiveAnalysisModel(account)` and `displayRunModel(selectedModel, account)` exactly as defined in "The new contract", point 7.
  - `src/store/ui-slice.ts`: `selectedModel: string | null` (`:122`), initial `null` (`:221`). `applyAccountDefaults` (`:597-607`): the payload type takes `defaultAnalysisModel: string | null`; when `!s.selectedModelExplicit`, `s.selectedModel = payload.defaultAnalysisModel || null`. `resetSelectedModelToDefault` (`:518-521`) takes `string | null`.
  - Request sites send a model only when there is one: `src/routes/index.tsx:699` passes `ui.selectedModel ?? undefined`; in `src/views/analysing.tsx` the blank-phase fallbacks at `:648` and `:652` become `phase0Pick ?? phase0Model ?? (defaultAnalysisModel || undefined)` (and the same for phase 1); `src/views/manuscript.tsx:974` sends `account.defaultAnalysisModel || undefined`. In `src/views/generation.tsx`, any request that passes the model passes `ui.selectedModel ?? undefined`.
  - Display and gate sites use `displayRunModel(ui.selectedModel, account)`: `src/views/analysing.tsx:477` (replacing `model ?? MODEL_OPTIONS[0].id`), `:473-474` (the display fallback for a blank phase becomes `effectiveAnalysisModel(account)`), `:1841`; `src/views/upload.tsx:313`; `src/routes/index.tsx:1380`; `src/views/generation.tsx:778-779`, `:1154-1155`; `src/hooks/use-local-analyzer-guard.tsx:119`; `src/components/analysing/phase-model-chip.tsx:72-73`.
  - Saved-default sites use `effectiveAnalysisModel(account)`: `src/components/settings/analyzer-request-controls.tsx:23`; `src/views/manuscript.tsx:963` (the quota warning); `src/components/analyzer-model-override-badge.tsx:22` (the comparison and the label), whose reset at `:40` dispatches `account.defaultAnalysisModel ?? null`.
  - `src/components/model-settings-form.tsx:146`, `:179` and `src/components/setup/step-defaults.tsx:38`, `:56`: local state from `account.defaultAnalysisModel ?? ''`, so the files compile. No other picker change here.
  - `src/store/config-slice.ts:46-76`: `saveOverride`, `resetKnob`, `resetGroup` and `resetAllConfig` each call `thunkAPI.dispatch(fetchAccountSettings())` after their API call succeeds. Import the thunk from `./account-slice` (that file does not import `config-slice`, so no cycle).
  - Remove the unused reducer `setDefaultAnalysisModel` (`src/store/account-slice.ts:186-188`) and any test of it. Declare it in the PR body under "Also fixed, found in passing".
- **Tests:**
  - `src/lib/models.test.ts` (it exists): `effectiveAnalysisModel` returns the chosen model, else the automatic model, else `FALLBACK_ANALYSIS_MODEL`; `displayRunModel` prefers a string `selectedModel`; an empty string counts as absent in both.
  - `src/store/ui-slice.test.ts`: the initial `selectedModel` is `null`; `fetchAccountSettings.fulfilled` with `defaultAnalysisModel: null, automaticAnalysisModel: 'some:tag'` leaves it `null` (the automatic model is never seeded); with a chosen model it becomes that model; with `selectedModelExplicit` true nothing changes.
  - `src/views/analysing.test.tsx` (or `src/views/analysing.phase-model-picks.test.tsx`, which already captures the `analyseManuscript` options at `:29`): (a) with `ui.selectedModel: null` and `account.defaultAnalysisModel: null`, the start request's options have `model === undefined`, `phase0Model === undefined` and `phase1Model === undefined`; (b) with only a phase-1 model saved, the request has `phase1Model` set and `phase0Model === undefined`; (c) with `account.automaticAnalysisModel: 'some:tag'` and nothing chosen, the residency gate is judged on `some:tag` (Start is enabled only when the mocked Ollama health lists `some:tag` as resident); (d) **the stale-snapshot case:** with nothing chosen, dispatch `saveOverride({ key: 'analyzer.ollama.model', value: 'other:tag' })` against a mocked API whose next `getUserSettings` returns `automaticAnalysisModel: 'other:tag'`, then start; assert `getUserSettings` was called again, the gate now judges `other:tag`, and the request still has `model === undefined`.
  - `src/store/config-slice.test.ts` (it exists): each of the four thunks triggers one `getUserSettings` call after success, and none after a rejected API call.
  - The script-review test that asserts the model sent (find it with `git grep -ln "runReviewScript" -- "src/**/*.test.tsx"`): with nothing chosen, `model` is `undefined`.
- **Mutations, each alone, with the test that must go red:** seed `selectedModel` from `effectiveAnalysisModel(payload)` → the "leaves it `null`" test; pass `displayRunModel(...)` as the request model in `routes/index.tsx` → (a); keep the old blank-phase fallback → (b); gate on `MODEL_OPTIONS[0].id` → (c); remove the refetch from `saveOverride` → (d) and the config-slice test.
- **Acceptance:**
  - `npm run openapi:types` leaves `git status` clean.
  - `npm run typecheck` passes.
  - `npm test` passes in full.
  - `git grep -n "MODEL_OPTIONS\[0\]\.id" -- src/views/analysing.tsx` returns nothing.
  - `git grep -n "setDefaultAnalysisModel" -- src` finds only the form's local state setter.
  - Each mutation's failing output is pasted.
- **Key files:** `openapi.yaml`, `src/lib/api-types.ts`, `src/lib/account-defaults.ts`, `src/lib/models.ts`, `src/store/ui-slice.ts`, `src/store/config-slice.ts`, `src/store/account-slice.ts`, `src/routes/index.tsx`, `src/views/analysing.tsx`, `src/views/manuscript.tsx`, `src/views/upload.tsx`, `src/views/generation.tsx`, `src/hooks/use-local-analyzer-guard.tsx`, `src/components/analysing/phase-model-chip.tsx`, `src/components/analyzer-model-override-badge.tsx`, `src/components/settings/analyzer-request-controls.tsx`, `src/components/model-settings-form.tsx`, `src/components/setup/step-defaults.tsx`, and the paired test files.
- **NOT in scope:** the Automatic option and anything else about the two pickers (Task 3); `FRONTEND_ACCOUNT_DEFAULTS` and the mock (Task 3); any server file; broadcasting account actions to other tabs; a refetch on any trigger other than the four config thunks.

### Task 3. The two pickers: Automatic, and no Automatic for a custom endpoint

*Benefit (user):* "not chosen" can be seen, picked and left, and cannot be picked where it has no meaning.

- **Background.** After Task 2 the frontend can hold `defaultAnalysisModel: null` but neither picker can show or choose it. The Model Manager form keeps the model in a `<select>` (`src/components/model-settings-form.tsx:285-305`), keeps the engine in separate local state that the model pick drives (`:155`, `:183`, `:291-292`) and that a second select edits directly (`:480-488`), and sends both on every save (`:252-266`). The first-run Defaults step saves on every pick (`src/components/setup/step-defaults.tsx:96-107`). Round 2 decisions: Automatic is offered for the local and Gemini engines only; the first-run step preselects it. The real server still rejects `null` until Task 7 (see "Two intermediate states"); mock mode accepts it from this task on.
- **What:**
  - `src/lib/models.ts`: `export function automaticOptionLabel(engine, account, catalog): string | null`. Returns `null` when `engine === 'openai'`. Otherwise returns `Automatic (<label>)`, where the label is `modelLabel(account.automaticAnalysisModel, catalog)`, but only when `account.automaticAnalysisModel` is present and `engine === account.analysisEngine`; otherwise plain `Automatic`. (The server's automatic model is for the saved engine; while the form's unsaved engine differs it would name the wrong model.)
  - `src/components/model-settings-form.tsx`:
    - The select's first option: when `automaticOptionLabel(analysisEngine, account, catalog)` is a string, `<option value="">` with that text. When it is `null` (engine `openai`) and the model state is `''`, a disabled `<option value="">Choose an endpoint model</option>`. When it is `null` and a model is set, no extra option.
    - `onChange`: for `''` set the model state only and leave the engine state alone; for any other value keep today's two calls (`:291-292`).
    - A new `const analysisModelMissing = analysisEngine === 'openai' && defaultAnalysisModel === ''`. While true, `onSave` returns early (beside the existing `sidecarUrlInvalid` check, `:251`), the Save button is disabled the same way, and one line with `data-testid="analysis-model-required"` reads "Pick an endpoint model, or change the Analyzer engine."
    - Dirty check (`:222`): `(defaultAnalysisModel || null) !== account.defaultAnalysisModel`.
    - Save payload (`:252-266`): include `defaultAnalysisModel: defaultAnalysisModel || null` only when that dirty comparison is true (round 3 decision 7: the form sends the model only when the user changed the picker, so a second tab still showing an older choice cannot re-choose it by saving something else). `analysisEngine` is sent as today.
    - The "both phases run on" label (`:354-360`): when the model state is a string, as today; when it is `''`, the same text as the Automatic option.
  - `src/components/setup/step-defaults.tsx`: the same first option, built with `automaticOptionLabel(account.analysisEngine, account, catalog)` and the same disabled placeholder rule; `handleAnalysisModelChange` (`:96-107`) sends `{ defaultAnalysisModel: null }` for `''` and today's payload otherwise.
  - `src/lib/account-defaults.ts:47`: `defaultAnalysisModel: null`; rewrite the comment above it (the lockstep rule now concerns `analysisEngine` and `FALLBACK_ANALYSIS_MODEL`).
  - `src/lib/models.test.ts:24-33`, the "Part 5 — fresh-user default coherence" test: it reads `FRONTEND_ACCOUNT_DEFAULTS.defaultAnalysisModel` as a string and breaks. Replace it, in the same describe block, with the invariant it was protecting in its new form: `FRONTEND_ACCOUNT_DEFAULTS.defaultAnalysisModel` is `null`; `FRONTEND_ACCOUNT_DEFAULTS.analysisEngine` is `'local'`; and `FALLBACK_ANALYSIS_MODEL` contains `:` and `engineForModelId(FALLBACK_ANALYSIS_MODEL)` is `'local'` (a Gemini fallback would make a fresh install display and gate as a cloud run). Do not delete the test without this replacement.
  - Mock, `src/lib/api.ts`: `MOCK_USER_SETTINGS` (`:7605-7611`) is returned with `automaticAnalysisModel` computed from its `analysisEngine` at read time: `'qwen3.5:4b'` for `local`, `'gemini-3.5-flash-lite'` for `gemini`, absent for `openai`. `mockPutUserSettings` (`:8164-8262`) throws the server's 400 shape when the patch touches `defaultAnalysisModel` or `analysisEngine` and the result would be engine `openai` with a `null` model. It already stores a `null` `defaultAnalysisModel` (it filters `undefined` only); confirm, and add nothing if so.
- **Tests:**
  - `src/lib/models.test.ts`: `automaticOptionLabel` for `local` with a matching saved engine, for `gemini`, for a differing saved engine (plain `Automatic`), and for `openai` (`null`).
  - `src/components/model-settings-form.test.tsx`:
    - with `defaultAnalysisModel: null, automaticAnalysisModel: 'some:tag', analysisEngine: 'local'` the select's value is `''` and its first option's text starts with `Automatic (`;
    - changing another field and saving sends a patch with no `defaultAnalysisModel` key;
    - picking a model and saving sends that string and its engine;
    - picking Automatic over a stored model makes the form dirty, the "both phases" label reads the Automatic text before Save, and saving sends `defaultAnalysisModel: null` with the engine unchanged;
    - with `null` and no other change the form is not dirty;
    - switching the engine select to `gemini` (unsaved) makes the option read plain `Automatic`;
    - switching the engine select to `openai` with the model on Automatic removes the Automatic option, shows `analysis-model-required`, and Save does nothing; picking an endpoint model clears it.
  - `src/components/setup/step-defaults.test.tsx` (find it with `git grep -l "step-defaults" -- "src/**/*.test.tsx"`): with the frontend defaults the select's value is `''` and the selected option starts with `Automatic`; picking a model saves it; picking Automatic afterwards dispatches a save with `defaultAnalysisModel: null`.
  - Playwright, one new case in `e2e/model-manager-dual-model.spec.ts` (it already opens `/#/models`, changes a field in this form and saves): the `account-default-analysis-model` select's value is `''` and its selected option text starts with `Automatic (`; select a listed model, Save, the value is that model; select the Automatic option, Save, the value is `''`. Mock mode keeps settings in memory, so the case does not reload.
- **Mutations, each alone, with the test that must go red:** always send `defaultAnalysisModel` in the patch → "no `defaultAnalysisModel` key"; compare the raw state in the dirty check → "not dirty"; set the engine when Automatic is picked → "engine unchanged"; render the Automatic option under `openai` → the `openai` test; drop the `engine === account.analysisEngine` condition from `automaticOptionLabel` → "plain `Automatic`".
- **Acceptance:**
  - `npm run typecheck` passes; `npm test` passes in full (many test files build account state from `FRONTEND_ACCOUNT_DEFAULTS`).
  - `git grep -n "account\.defaultAnalysisModel\|account?\.defaultAnalysisModel" -- src ":!*.test.ts" ":!*.test.tsx"` lists only `model-settings-form.tsx`, `step-defaults.tsx`, `analyzer-model-override-badge.tsx` (the reset), `analysing.tsx` (the blank-phase request fallback) and `manuscript.tsx` (the script-review request).
  - `npx playwright test e2e/model-manager-dual-model.spec.ts e2e/analyzer-endpoints.spec.ts --project=chromium` passes.
  - Each mutation's failing output is pasted.
- **Key files:** `src/lib/models.ts`, `src/lib/models.test.ts`, `src/lib/account-defaults.ts`, `src/components/model-settings-form.tsx`, `src/components/model-settings-form.test.tsx`, `src/components/setup/step-defaults.tsx` and its test, `src/lib/api.ts`, `e2e/model-manager-dual-model.spec.ts`.
- **Responsive / touch:** one extra `<option>` in two existing selects and one line of inline text; no layout, target-size or hover change. If `npm run test:e2e:visual` shows a diff on a view that renders either select, report it; do not regenerate a baseline without saying so in the PR body.
- **NOT in scope:** any server file; the badge's wording; a note beside the Advanced Settings model rows; `src/components/settings/analyzer-endpoints-section.tsx` (it only writes a choice); making the mock's automatic model follow a mock config override.

### Task 4. The server reports the automatic model

*Benefit (user):* the picker can say which model Automatic means, and the Start gate can warm the right one.

- **Background.** The frontend reads an optional `automaticAnalysisModel` from the settings response (Tasks 2-3) and falls back to the literal `qwen3.5:4b` while the server does not send it. `getResolvedOllamaModel` (`server/src/config/ollama-resolved.ts:42-55`) holds the env → override → default chain inline after its saved-model check. The response is built by `envDerived` (`server/src/routes/user-settings.ts:94-134`; type at `:65-92`). This task changes no stored value and no precedence.
- **What:**
  - In `config/ollama-resolved.ts`, move lines `:47-54` (the knob lookup, its guard, and the endpoint-id fallback) into `export function getAutomaticOllamaModel(): string`, and have `getResolvedOllamaModel` call it after its saved-model check. Add `export function getAutomaticAnalysisModel(engine: AnalysisEngine): string | null`: `null` for `'openai'`, `configValue<string>('analyzer.gemini.model')` for `'gemini'`, `getAutomaticOllamaModel()` for `'local'`. Import the `AnalysisEngine` type from `../analyzer/model-id.js`.
  - `envDerived`: compute `const automatic = getAutomaticAnalysisModel(settings.analysisEngine)` and add `automaticAnalysisModel: automatic` to the response only when it is not `null`. Add the optional member to `UserSettingsResponse` with a one-line comment (read-only, never stored, display only).
- **Tests:**
  - `server/src/config/ollama-resolved.test.ts`: `getAutomaticAnalysisModel('local')` follows `OLLAMA_MODEL`, then the override, then the default, and ignores a chosen `defaultAnalysisModel`; `('gemini')` returns the `analyzer.gemini.model` value; `('openai')` returns `null`; an endpoint id in `OLLAMA_MODEL` gives the registry default.
  - `server/src/routes/user-settings.test.ts`: with `OLLAMA_MODEL=some:tag`, `GET` returns `automaticAnalysisModel: 'some:tag'`; after `PUT { analysisEngine: 'gemini' }` the response's value equals the `analyzer.gemini.model` value; with engine `openai` and an endpoint model saved, the response has no `automaticAnalysisModel` key; `PUT { automaticAnalysisModel: 'x:y' }` answers 200 and the next `GET` does not return `x:y`.
- **Mutations, each alone:** return `settings.defaultAnalysisModel` from `envDerived` for the new field → the `some:tag` route test; make `getAutomaticOllamaModel` return the literal `'x:y'` → the `('local')` cases in `ollama-resolved.test.ts`. (Task 1's P4 does not go red until Task 7: the factory field still answers first.)
- **Acceptance:** `npm --prefix server run test -- src/config/ollama-resolved src/routes/user-settings.test.ts` passes; `npm run typecheck` passes; `npm run check:cycles` passes; both mutations' failing output is pasted.
- **Key files:** `server/src/config/ollama-resolved.ts`, `server/src/config/ollama-resolved.test.ts`, `server/src/routes/user-settings.ts`, `server/src/routes/user-settings.test.ts`.
- **NOT in scope:** the schema, the defaults, any disk write, `openapi.yaml` (Task 2), the Gemini run path (Task 6).

### Task 5. A colon-less Ollama model resolves as `<tag>:latest`

*Benefit (user):* `OLLAMA_MODEL=llama2` is shown, warmed and gated as the local model it is, instead of being read as a cloud model by the browser.

- **Background.** Round 3 decision 9. The shared model-id rule classifies any id without a `:` as Gemini (`server/src/analyzer/model-id.ts:24-27`; `src/lib/model-id.ts`). The Ollama model the server resolves from the `analyzer.ollama.model` knob (env `OLLAMA_MODEL`, then the Advanced Settings override, then the default) is returned as typed, so a bare `llama2` reaches the settings response's `automaticAnalysisModel`, the health check and the inventory without a tag, and the analysing view treats it as a cloud run: no residency check and no warm. Ollama treats `llama2` and `llama2:latest` as the same model, and the repo's per-model maps already compare the two forms as one (`normalizeModelTag` and `entryForModelTag` in `server/src/analyzer/ollama-tag.ts`). After Task 4 the knob is resolved in exactly one function, `getAutomaticOllamaModel()` in `server/src/config/ollama-resolved.ts`; confirm with `git grep -n "getKnob('analyzer.ollama.model')\|configValue<string>('analyzer.ollama.model')" -- server/src ":!*.test.ts"`, which must list that function only.
- **What:**
  - `server/src/analyzer/ollama-tag.ts`: `export function withLatestTag(model: string): string`. Trim the input. Take the last path segment (the text after the final `/`, or the whole string). When that segment contains no `:`, return the trimmed input plus `:latest`; otherwise return the trimmed input. Its doc comment says: this makes a model id, `normalizeModelTag` makes a map key, and the two go in opposite directions on purpose.
  - `server/src/config/ollama-resolved.ts`, in `getAutomaticOllamaModel()`: keep the existing endpoint-id fallback first (an endpoint id returns the registry default), then return `withLatestTag(resolved)`. Import from `../analyzer/ollama-tag.js` (a leaf whose one import is `model-id.ts`).
  - Nothing in the config resolver, the registry, `GET /api/config` or any stored value changes. No frontend file changes.
- **Tests:**
  - `server/src/analyzer/ollama-tag.test.ts` (create it if absent; `git ls-files server/src/analyzer/ollama-tag.test.ts`), one table, one row per line of the table under "A colon-less Ollama tag becomes `<tag>:latest`" in this plan, except the endpoint-id row: `llama2`, `library/llama2`, `hf.co/org/model`, `localhost:5000/ns/model`, `qwen3.5:4b`, `llama2:latest`, `hf.co/org/model:Q4_K_M`, `llama2@sha256:abc`, and `'  llama2  '`.
  - `server/src/config/ollama-resolved.test.ts`:
    - N1: `OLLAMA_MODEL=llama2`, cache reset → `getResolvedOllamaModel()` is `llama2:latest`, and `inferEngineFromModelId` of it is `'local'`.
    - N2: no env, `configOverrides: { 'analyzer.ollama.model': 'llama2' }`, `defaultAnalysisModel: ''` → `llama2:latest`.
    - N3: `OLLAMA_MODEL=openai:lab::m` → still the registry default, unchanged.
    - N4: `getAutomaticAnalysisModel('local')` with `OLLAMA_MODEL=llama2` → `llama2:latest`.
    - N5: a chosen `defaultAnalysisModel: 'gemma3:12b'` with `OLLAMA_MODEL=llama2` → `gemma3:12b` (the chosen branch is not touched).
    - One existing assertion changes: the test "ignores an endpoint id in the saved Advanced Settings override" ends by expecting an override of `llama2` to resolve as `llama2`; it now expects `llama2:latest`.
  - `server/src/routes/user-settings.test.ts`: with `OLLAMA_MODEL=llama2`, `GET` returns `automaticAnalysisModel: 'llama2:latest'`.
  - The config route's test file (find it with `git grep -l "/api/config" -- "server/src/routes/*.test.ts"`): after saving the override `analyzer.ollama.model = 'llama2'`, the value the config response reports for that key is still `llama2` (the field shows what was typed).
  - The keep-alive test file (find it with `git grep -l "analyzerKeepAliveByModel" -- "server/src/analyzer/*.test.ts" "server/src/routes/*.test.ts"`): with `analyzerKeepAliveByModel: { llama2: 1800 }`, the keep-alive looked up for the model `llama2:latest` is 1800. This pins existing behaviour that the change now depends on; it should pass before the production edit.
  - `src/lib/models.test.ts`: `engineForModelId('llama2:latest')` is `'local'` and `isOllamaModelResident('llama2:latest', ['llama2:latest'])` is `true`. Also existing behaviour, pinned because the fix relies on it.
- **Mutations, each alone, with the test that must go red:** remove the `withLatestTag` call from `getAutomaticOllamaModel` → N1, N2, N4 and the route test; test the whole string for a `:` instead of the last segment → the `localhost:5000/ns/model` row; apply `withLatestTag` in the config resolver instead → the config route test; swap the order so `withLatestTag` runs before the endpoint-id fallback and the fallback is skipped → N3.
- **Acceptance:** `npm --prefix server run test -- src/analyzer/ollama-tag src/config/ollama-resolved src/routes/user-settings.test.ts` passes, plus the two files found by grep; `npm test -- src/lib/models.test.ts` passes; `npm run typecheck` and `npm run check:cycles` pass; `git diff --stat` shows no file under `src/` other than `src/lib/models.test.ts`; the four mutations' failing output is pasted.
- **Key files:** `server/src/analyzer/ollama-tag.ts`, `server/src/analyzer/ollama-tag.test.ts`, `server/src/config/ollama-resolved.ts`, `server/src/config/ollama-resolved.test.ts`, `server/src/routes/user-settings.test.ts`, `src/lib/models.test.ts`, and the two test files found by grep.
- **NOT in scope:** a chosen `defaultAnalysisModel`, a per-run pick or a per-phase model without a colon (the grammar reads those as Gemini ids and nothing can tell them apart); the `analyzer.personaGeneration.localModel` knob; rewriting a stored override; changing `normalizeModelTag` or the model-id grammar; the help text (Task 8).

### Task 6. Gemini: a picked Gemini model beats `GEMINI_MODEL` on runs that send no model

*Benefit (user):* the picked Gemini model is used by script review and by a blank phase in a split, not only by runs where the browser happens to send it.

- **Background.** Round 2 decision 6. With engine `gemini` and no request model, `selectAnalyzer` uses `opts.model ?? configValue<string>('analyzer.gemini.model')` (`server/src/analyzer/index.ts:157`) and the pre-run check uses the same knob (`server/src/analyzer/preflight.ts:30`). Neither reads the model picked in Model Manager. The knob resolves `GEMINI_MODEL`, then the saved override, then the registry default (`server/src/config/registry.ts:1119-1136`). A Gemini model id is a string with no `:` (`inferEngineFromModelId`, `server/src/analyzer/model-id.ts`). This task does not depend on the field being nullable: before Task 7 "nothing picked" is the factory `qwen3.5:4b`, which is not a Gemini id, so the knob still wins.
- **What:**
  - `config/ollama-resolved.ts`: `export function getResolvedGeminiAnalysisModel(): string`: when the cached `defaultAnalysisModel` is a non-empty string and `inferEngineFromModelId` says `'gemini'`, return it; otherwise `configValue<string>('analyzer.gemini.model')`. Read the cached value with `getCachedDefaultAnalysisModelIfSet()`, as `getResolvedOllamaModel` does.
  - `analyzer/index.ts:157`: `opts.model ?? getResolvedGeminiAnalysisModel()`.
  - `analyzer/preflight.ts:30`: `return getResolvedGeminiAnalysisModel();`.
  - Do not change the other readers of the knob: `analyzer/index.ts:270` (the fallback target), `routes/analysis.ts:3612` (cloud escalation), `analyzer/fallback-target.ts:57` (a label), `analyzer/attribution-eval/run-eval-cli.ts:32`, `:95` and `run-eval.ts:270` (the offline eval tool).
- **Tests,** in `server/src/config/ollama-resolved.test.ts` and the file that already tests `selectAnalyzer` (find it with `git grep -l "selectAnalyzer(" -- "server/src/analyzer/*.test.ts"`):
  - G1: `defaultAnalysisModel: 'gemini-3.6-flash'`, `GEMINI_MODEL=gemma-4-31b-it` → `getResolvedGeminiAnalysisModel()` is `gemini-3.6-flash`.
  - G2: `defaultAnalysisModel: 'qwen3.5:4b'` (a local tag), `GEMINI_MODEL=gemma-4-31b-it` → `gemma-4-31b-it`.
  - G3: an endpoint id saved, `GEMINI_MODEL` set → the env value.
  - G4: `selectAnalyzer({})` with engine `gemini`, a Gemini key, `defaultAnalysisModel: 'gemini-3.6-flash'` and `GEMINI_MODEL=gemma-4-31b-it` → `selection.model === 'gemini-3.6-flash'`; with `{ model: 'gemini-3.5-flash-lite' }` the request model still wins.
  - G5: `preflightTargets(['phase0'], undefined, settings)` under engine `gemini` with the same picked model → `modelId: 'gemini-3.6-flash'`.
  - G6: with a local primary and fallback target `gemini`, the fallback model is the knob's value, not affected by this task.
- **Mutations, each alone:** restore the knob read at `index.ts:157` → G4; restore it at `preflight.ts:30` → G5; drop the "is a Gemini id" condition in the new function → G2.
- **Acceptance:** `npm --prefix server run test -- src/config/ollama-resolved src/analyzer` passes; `npm run test:server-slow` passes (`src/analyzer/gemini.test.ts` is in the slow list, `server/vitest.config.slow.ts:45-57`); `npm run typecheck` and `npm run check:cycles` pass; the three mutations' failing output is pasted.
- **Key files:** `server/src/config/ollama-resolved.ts`, `server/src/config/ollama-resolved.test.ts`, `server/src/analyzer/index.ts`, `server/src/analyzer/preflight.ts`, and the `selectAnalyzer` and preflight test files.
- **NOT in scope:** the fallback target, cloud escalation, the eval tool; the wording of the `analyzer.gemini.model` help text (Task 8); any frontend file.

### Task 7. Nullable storage, the read rule, the marker, the resolver, and `openai` with nothing chosen

*Benefit (user / technical):* both halves of round 1: with nothing chosen `OLLAMA_MODEL` and the override apply, and a chosen model, the factory one included, beats them.

- **Background.** `defaultAnalysisModel` is `z.string().min(1).max(120)` (`server/src/workspace/user-settings.ts:293`) with the factory value `'qwen3.5:4b'` (`:477`). `deriveSettingsFromRaw` (`:1202-1216`) merges the defaults under the file's content and parses. All six settings writers (`writeUserSettings` `:1526-1573`, `writeGeminiApiKey`, `mutateUserSettings` `:1966`, `writeUpgradeMeta`, `writeSetupCompletedAt`, `writeTourCompletedAt`) pass their merged object through the disk-shape function (see Global constraints for its name) before `writeJsonAtomic`. The settings file is shared with every other checkout's server (`server/src/workspace/user-settings-path.ts:29-33`); a build without this change fails its whole parse on a `null` model and then overwrites the file with defaults, drops any key it does not know, and writes `qwen3.5:4b` back whenever the key is absent (all observed on `c895a7a5`). Task 1's tests P1, P2, P3 and P6 are `it.fails` today. The frontend already sends `null` for Automatic and never offers it under engine `openai` (Tasks 2-3).
- **What, in `server/src/workspace/user-settings.ts`:**
  - Schema: `defaultAnalysisModel: z.string().min(1).max(120).nullable()`. `DEFAULT_USER_SETTINGS.defaultAnalysisModel = null`; rewrite the comment above it (`:470-476`): the shipped model now lives in the `analyzer.ollama.model` registry default.
  - `export const OLDER_BUILD_ANALYSIS_MODEL_FILL = 'qwen3.5:4b';` with this comment: "What builds before #5127 write for an absent defaultAnalysisModel. Fixed: builds from #5127 on never write a model for an absent key, so this value never changes and nothing is ever added to it, whatever the shipped default becomes."
  - `export function normalizeAnalysisModelChoice(raw: unknown): unknown`: pure, never throws, returns `raw` itself when it is not an object or has nothing to change. It implements the table under "Rule 3" in this plan: delete `defaultAnalysisModel` when it is not a non-empty string; delete it when it equals `OLDER_BUILD_ANALYSIS_MODEL_FILL` and `defaultAnalysisModelChosen` is not `true`. Call it in `deriveSettingsFromRaw` on `loaded`, after `dropInvalidEndpointEntries` and before the default merge. Do NOT feed its output into `migrated`: the read must not rewrite the file.
  - `toDiskShape`: when the model is a string, the written object also carries `defaultAnalysisModelChosen: true`; otherwise it carries neither `defaultAnalysisModel` nor `defaultAnalysisModelChosen`. Add the step beside plan 299's `sidecarUrl` step. The function already returns a new object and must keep doing so (the cache keeps `merged`). Plan 299's guard test `user-settings.disk-shape.guard.test.ts` must still pass unchanged.
  - `getCachedDefaultAnalysisModelIfSet` (`:1452-1460`): return type `string | null | undefined`; rewrite its comment.
- **What, elsewhere:**
  - `server/src/config/ollama-resolved.ts`: the saved-model check already skips a falsy value; rewrite the doc comment at `:28-41` to the four-step order in "The new contract", point 3.
  - `server/src/analyzer/errors.ts:296-316`: add `'none-chosen'` to the reason union, with the message "The analyzer engine is OpenAI-compatible, but no endpoint model is chosen." Update the comment that lists the reasons.
  - `server/src/routes/failure-taxonomy.ts:1347-1353`: a `none-chosen` branch beside the other two, with the remediation "Pick an endpoint model as the default analysis model (Model Manager, Analysis model), or change the analyzer engine."
  - `server/src/analyzer/index.ts:118-127`: when engine is `openai`, `opts.model` is absent and `settings.defaultAnalysisModel` is `null`, throw `new AnalyzerEndpointMissingError('', 'settings', 'none-chosen')`. `:137`: parse the saved model only when it is a string.
  - `server/src/analyzer/preflight.ts:29`: the same throw for `openai` with a `null` model.
  - `server/src/routes/setup-readiness.ts:47`: `null` gives `false`.
  - `server/src/workspace/analyzer-endpoints.ts:68`: `defaultAnalysisModel: string | null`; make its reader skip `null`.
  - `server/src/routes/user-settings.ts`, `PUT` handler, after `const stored = await readUserSettings()` (`:207`): when the body has an own `defaultAnalysisModel` or `analysisEngine` key, compute the engine and the model the save would leave (the body's value when the key is present, else the stored one); when the engine is `openai` and the model is `null`, answer 400 `{ error: 'Invalid user settings.', issues: [{ path: ['defaultAnalysisModel'], message: 'Automatic is not available for the OpenAI-compatible engine. Pick an endpoint model.' }] }` and write nothing.
  - `server/src/config/ollama-resolved.precedence.test.ts`: change every `it.fails` to `it`.
  - **Plan 299's fixture helper.** `git grep -n "settingsFile" -- server/src/workspace/user-settings.test.ts` shows the helper plan 299 added (it spreads `DEFAULT_USER_SETTINGS`, drops a `null` `sidecarUrl` and adds `schemaVersion: 2`). Extend it: it also drops a `null` `defaultAnalysisModel`, and adds `defaultAnalysisModelChosen: true` when the resulting object holds a string model. Then `git grep -n "JSON.stringify(DEFAULT_USER_SETTINGS" -- "server/src/**/*.test.ts"`: any hit that writes a settings file now writes a `null` model, a shape no writer produces; move it onto the helper. If the helper's name or shape differs from this description, stop and report what is there.
- **Tests,** new unless stated, in `server/src/workspace/user-settings.test.ts`:
  - **S1, six writers, nothing chosen.** Table over the six writers, each starting with no file: `writeUserSettings({ displayName: 'Scratch' })`, `writeGeminiApiKey('k')`, `mutateUserSettings(() => ({ displayName: 'Scratch' }))`, `writeUpgradeMeta({ showWhatsNew: true })`, `writeSetupCompletedAt(...)`, `writeTourCompletedAt(...)` (give the last two the argument their existing tests give them). Assert the raw file has no own `defaultAnalysisModel` key and no `defaultAnalysisModelChosen` key; reset the cache, read, assert `defaultAnalysisModel === null`.
  - **S2, six writers, a model chosen.** `writeUserSettings({ defaultAnalysisModel: 'gemma3:12b' })`, then each of the other five writers: the raw file still holds `gemma3:12b` and `defaultAnalysisModelChosen: true`.
  - **S3, the read table.** One case per row of "Rule 3": write the bytes, read, assert the in-memory value, and assert the file's bytes are unchanged by the read. Write each fixture stamped (`"schemaVersion": 2`) and without a `sidecarUrl` key, so plan 299's own read-time migration has nothing to rewrite and any rewrite seen is this plan's.
  - **S4, the file another build leaves.** Write `{ "defaultAnalysisModel": "qwen3.5:4b", "schemaVersion": 2, "displayName": "Scratch" }`. Read. `defaultAnalysisModel === null`, `displayName === 'Scratch'`, and with `OLLAMA_MODEL=some:tag`, `getResolvedOllamaModel() === 'some:tag'`.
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
    - under engine `openai` with an endpoint model saved, `PUT { defaultAnalysisModel: null }` → 400 with an issue on `defaultAnalysisModel`, file unchanged;
    - with nothing chosen, `PUT { analysisEngine: 'openai' }` → the same 400;
    - on a file hand-written as engine `openai` with no model, `PUT { displayName: 'x' }` → 200.
  - The file that tests `selectAnalyzer`'s endpoint refusals (find it with `git grep -l "not-an-endpoint" -- "server/src/**/*.test.ts"`): engine `openai` with `defaultAnalysisModel: null` and no request model throws `AnalyzerEndpointMissingError` with reason `none-chosen`; with a request model that names a saved endpoint it does not throw; engine `local` with `null` and `OLLAMA_MODEL=some:tag` selects `some:tag`.
  - The preflight test file: `preflightTargets(['phase0', 'phase1'], undefined, settings)` with nothing chosen and `OLLAMA_MODEL=some:tag` returns `modelId: 'some:tag'` and a `source` that is not `'run-pick'` for both phases; under engine `openai` with `null` it throws `none-chosen`.
  - `server/src/routes/failure-taxonomy.test.ts`: a `none-chosen` error classifies as `analyzer-endpoint-missing` with the new remediation.
  - Existing tests that expect the string default from a fresh read or from `DEFAULT_USER_SETTINGS` are updated to `null`; a test that seeds `defaultAnalysisModel: ''` may keep doing so.
- **Mutations, each alone, with the test that must go red:**
  - restore the string default at `DEFAULT_USER_SETTINGS` → P1 and P6;
  - remove the `normalizeAnalysisModelChoice` call → S4 and S3's "exactly `qwen3.5:4b`, no marker" row (P6 does not go red here: its file has no model key, so the merged default is already `null`);
  - drop the marker condition from the rule (treat every `qwen3.5:4b` as not chosen) → P7;
  - stop the disk-shape function writing the marker → P7;
  - stop the disk-shape function deleting a `null` model → S1;
  - feed the normalised object into `migrated` → S3's "bytes unchanged" assertion on the "exactly `qwen3.5:4b`, no marker" row;
  - remove the `openai` check from the `PUT` handler → the two 400 route tests;
  - remove the throw at `analyzer/index.ts` → the `none-chosen` selection test.
- **Acceptance:**
  - `npm --prefix server run test -- src/config/ollama-resolved src/workspace/user-settings src/routes/user-settings.test.ts src/analyzer src/routes/failure-taxonomy.test.ts` passes.
  - `git grep -n "it.fails" -- server/src/config/ollama-resolved.precedence.test.ts` returns nothing.
  - `npm run test:server` passes once at this commit.
  - `npm run test:server-slow` passes once at this commit: `src/routes/setup-readiness.route.test.ts` covers the edited `setup-readiness.ts` and is excluded from `test:server` (`server/vitest.config.slow.ts:45-57`).
  - `npm run typecheck` and `npm run check:cycles` pass.
  - Each of the eight mutations' failing output is pasted.
- **Key files:** `server/src/workspace/user-settings.ts`, `server/src/workspace/user-settings.test.ts`, `server/src/config/ollama-resolved.ts`, `server/src/config/ollama-resolved.precedence.test.ts`, `server/src/analyzer/errors.ts`, `server/src/analyzer/index.ts`, `server/src/analyzer/preflight.ts`, `server/src/routes/failure-taxonomy.ts`, `server/src/routes/setup-readiness.ts`, `server/src/workspace/analyzer-endpoints.ts`, `server/src/routes/user-settings.ts`, and the paired test files.
- **NOT in scope:** a file rewrite on read; `sidecarUrl`; `defaultTtsModelKeyExplicit`; reading or changing `schemaVersion`'s meaning; any frontend file.

### Task 8. Wording: the registry descriptions, `.env.example`, the wiki, release notes

*Benefit (user / technical):* the documented precedence matches the code (the issue's acceptance).

- **Background.** Three registry help texts describe the old order, and each is generated into `server/.env.example` by `npm run config:sync`: `analyzer.ollama.model` (`server/src/config/registry.ts:1113`: "the last-resort fallback. The Model Manager model picker takes precedence"), `analyzer.gemini.model` (`:1123`: "Gemini model used directly (engine=gemini)…"), and `analyzer.fallback.target` (`:1143`: its `"local"` clause reads "the saved Ollama model; when the saved default is an endpoint, OLLAMA_MODEL, else the Advanced Settings analyzer.ollama.model override, else the shipped default"). The hand-written block at `server/.env.example:21-28` says `OLLAMA_MODEL` "is only consulted as a last-resort fallback (no UI pick, no Ollama-shape default)". After Tasks 6-7 the order is: a model chosen in the picker, then the env var, then the Advanced Settings override, then the shipped default, for both the Ollama and the Gemini model.
- **What:**
  - `registry.ts:1113` help: `Ollama model tag used for local analysis when no analysis model is chosen in Model Manager (the picker reads "Automatic"). OLLAMA_MODEL beats this setting; a model chosen in the picker beats both. A name without a tag (llama2) means its :latest tag.` Rewrite the trailing comment at `:1115`: it cites "`.env.example` (line 23)" and `DEFAULT_USER_SETTINGS.defaultAnalysisModel`, both now wrong; say this default is the shipped local analysis model.
  - `registry.ts:1123` help: keep its text and change the opening sentence to `Gemini model used when the analyzer engine is Gemini and no Gemini model is chosen in Model Manager, and as the fallback when Analyzer fallback is gemini. GEMINI_MODEL beats this setting; a Gemini model chosen in the picker beats both for a Gemini run.`
  - `registry.ts:1143` help, the `"local"` clause only: `"local": the Ollama model a local run uses (the Ollama model chosen in Model Manager; when none is chosen, or the chosen model is not an Ollama model, OLLAMA_MODEL, else the Advanced Settings analyzer.ollama.model override, else the shipped default).`
  - Run `npm run config:sync`; commit the regenerated `server/.env.example`.
  - `server/.env.example:21-26`, hand-written: "Which Ollama model runs: a model chosen under Admin → Model Manager → Defaults for new books → Analysis model wins. While that picker reads "Automatic", OLLAMA_MODEL below is used, then the Advanced Settings "Ollama model" value, then the shipped default."
  - `src/components/model-settings-form.tsx:493`, the Ollama URL row's sublabel: replace "The Ollama model tag is whatever you pick above under "Analysis model"" with "The Ollama model is the one picked above under "Analysis model", or the server's default while that reads Automatic".
  - `docs/wiki/Model-Manager.md:60`: the "Analysis model" row says the default is Automatic and what Automatic resolves to.
  - `docs/release-notes-next.md` and `RELEASE_NOTES.md`: the entries under "Release notes" below.
  - This plan: `status: active` when the chain starts; Ship notes when it ships; the `docs/features/INDEX.md` entry kept in step.
- **Test:** `npm run config:check` already fails when the generated block and the registry disagree. Add assertions to the config test file that reads knob help (find it with `git grep -l "analyzer.ollama.model" -- "server/src/config/*.test.ts"`): the help for `analyzer.ollama.model` does not contain `last-resort`; the help for `analyzer.fallback.target` does not contain `the saved Ollama model;`.
- **Mutation that must turn it red:** put the old `analyzer.ollama.model` help sentence back.
- **Acceptance:** `npm run config:check` passes; `git grep -n "last-resort fallback" -- server/.env.example server/src/config/registry.ts` returns only the unrelated comment about `gemma-4-31b-it` (`registry.ts:1127`); `git grep -n "the saved Ollama model;" -- server/.env.example server/src/config/registry.ts` returns nothing; both release-notes files hold the new entries; `npm run verify:fast:branch` passes on the finished branch; the mutation's failing output is pasted.
- **Key files:** `server/src/config/registry.ts`, `server/.env.example`, `src/components/model-settings-form.tsx`, `docs/wiki/Model-Manager.md`, `docs/release-notes-next.md`, `RELEASE_NOTES.md`, `docs/features/INDEX.md`, this plan.
- **NOT in scope:** the on-box register (Task 9); CLAUDE.md.

### Task 9. Record the on-box acceptance that is owed

*Benefit (technical):* the one thing no test here can prove is on the register before the PR merges (CLAUDE.md, Before-shipping step 3).

- **Background.** The analysing view enables Start only when Ollama is reachable and the run's model is resident (`src/views/analysing.tsx:530-531`, `:562-565`, `:1677`), and it warms the model it expects (`:1471`). After this change that expected model, for a run with nothing chosen, is the server's `automaticAnalysisModel`, while the model actually run is resolved by the server when the request arrives. Unit tests pin each half against mocks. Only a real Ollama daemon with a second model pulled can show that the gate warms the same model the run then uses, and that the run starts. The register is `docs/testing/onbox-acceptance-register.md`; its styled live view is the hand-authored `docs/testing/onbox-acceptance-register-live-view.html`; the rules for adding a row are in the register's own "How this register works" section (`:9-26`) and its "Live view" section (`:28-46`).
- **What:**
  - Add one row to **Group B** ("Local Ollama analyzer only, no TTS sidecar"). Take its ID from the group's `<!-- next-id: … -->` marker (`B111` at `c895a7a5`; re-read it, it may have moved) and bump the marker in the same commit. Copy the shape of the newest existing Group B row (its Owed / Proven / Setup / Criteria parts).
  - Row title: "The env and Advanced Settings analysis models reach a real run when nothing is chosen (#5127, plan 301)". Setup: a box with Ollama running and two models pulled, `qwen3.5:4b` and one other (called X below); no TTS sidecar needed; a third model pulled without a tag for criterion 5; a Gemini key for criterion 6 only.
  - Criteria, each with what to observe:
    1. `OLLAMA_MODEL=X` in `server/.env`, the Analysis model picker on Automatic. The picker reads `Automatic (X)`. On the analysing view of any small book the analyzer pill warms X, Start becomes enabled, and after Start the phase chip names X, the server log's `[analysis] request received` line shows `model="(saved/default)"`, and `ollama ps` lists X.
    2. Remove `OLLAMA_MODEL`, restart, set Advanced Settings → "Ollama model" to X and save. Without reloading the page, the analysing view warms X and a run uses X.
    3. With `OLLAMA_MODEL=X` back, pick "Qwen3.5 4B" in the picker and save. A run uses `qwen3.5:4b` and the log line shows `model="qwen3.5:4b"`.
    4. Choose Automatic again and save. A run uses X again.
    5. With a model that was pulled without a tag (for example `ollama pull llama2`): set `OLLAMA_MODEL` to the bare name, restart. `ollama list` and `ollama ps` show the model as `<name>:latest`; the picker reads `Automatic (<name>:latest)`; the analysing view warms it, Start becomes enabled and the run completes its first phase. Advanced Settings → "Ollama model" still shows the bare name if it was typed there.
    6. With a Gemini key: set the Analyzer engine to Gemini with the picker on Automatic. The picker names the `GEMINI_MODEL` model and a run uses it. Pick a different Gemini model, save, and start script review on one chapter: the review runs on the picked model.
  - Mirror the row in the live view HTML, in Group B, copying the markup of the newest Group B row there. Bump Group B's count in "At a glance" and the owed total in the markdown, then run `npm run register:build` (it regenerates the live view's derived figures) and `npm run stamp:publish-token`.
  - There is no per-feature run sheet for this plan: the criteria live in the row. Say so in the row's "criteria live in" pointer by naming this plan.
- **Acceptance:** `npm run check:onbox-register` passes; `npm run register:build` leaves `git status` clean when run a second time; `git diff --stat` for this commit shows exactly the register, the live view, and (if `stamp:publish-token` writes one) its token file; the PR body states that the live view must be published by the session that owns the PR, following `docs/testing/onbox-acceptance-register-publishing.md`, and that this task did not publish it.
- **Key files:** `docs/testing/onbox-acceptance-register.md`, `docs/testing/onbox-acceptance-register-live-view.html`.
- **NOT in scope:** publishing the live view (it needs the canonical artifact URL and the `--against-published` check, which a queue agent cannot run); running the acceptance; any code.

## Test plan

### Automated coverage

- Vitest server `server/src/config/ollama-resolved.precedence.test.ts`: P1-P7.
- Vitest server `server/src/config/ollama-resolved.test.ts`: `getAutomaticAnalysisModel`, N1-N5, G1-G3.
- Vitest server `server/src/analyzer/ollama-tag.test.ts`: the `withLatestTag` table; plus the config-route and keep-alive pins of Task 5.
- Vitest server, `selectAnalyzer` and preflight tests: G4-G6, the `none-chosen` refusal, the source stamp for a run with no model.
- Vitest server `server/src/workspace/user-settings.test.ts`: S1-S7.
- Vitest server `server/src/routes/user-settings.test.ts`: `null` round-trip, 400 on an empty string, `automaticAnalysisModel`, no marker in a response, the stale-tab case, the three `openai` cases.
- Vitest frontend: the two helpers and `automaticOptionLabel`; the `ui.selectedModel` seed; "no model sent" for the analysis request, a blank phase and script review; the residency gate on the automatic model; the refetch after a config write; both pickers.
- Playwright: one case in `e2e/model-manager-dual-model.spec.ts`.
- Not covered by an automated test: a real build without this change reading and rewriting the file (S4 pins this build's side; the other side was observed once on `c895a7a5` and is step 6 below), and a real Ollama run (Task 9's row).

### Manual acceptance walkthrough

Run in the PR; results go in the PR body. It needs no Ollama, GPU or sidecar and starts no analysis: Start is disabled without a reachable Ollama holding the run's model (`src/views/analysing.tsx:530-531`, `:1677`), so a run is the on-box row's job, not this walkthrough's. Every server here runs with `USER_SETTINGS_FILE` pointing at one scratch file, and the real file's sha256 is taken before step 1 and after step 6.

New build: `npm run dev` in the implementation worktree, with `OLLAMA_MODEL=some:tag` in its `server/.env`.

1. Start with the scratch file holding `{"defaultAnalysisModel":"qwen3.5:4b","displayName":"Scratch","lastSeenAppVersion":"<the version in package.json>"}`. (Without `lastSeenAppVersion` the boot upgrade coordinator writes the file before anything else, `server/src/workspace/upgrade-coordinator.ts:187-192`; with it the coordinator does nothing.) `GET /api/user/settings` returns `defaultAnalysisModel: null` and `automaticAnalysisModel: "some:tag"`. The scratch file still holds `"defaultAnalysisModel": "qwen3.5:4b"` and no `defaultAnalysisModelChosen`.
2. `GET /api/models/inventory` returns `resolvedOllamaModel: "some:tag"`. Open Model Manager: the Analysis model picker reads `Automatic (some:tag)`.
3. Open the analysing view of any imported book. The analyzer pill and the phase chips name `some:tag` (Start stays disabled; that is expected here). In the browser's devtools, confirm no request to `/api/` has been sent with a `model` field.
4. In the picker choose "Qwen3.5 4B", Save. The file holds `"defaultAnalysisModel": "qwen3.5:4b"` and `"defaultAnalysisModelChosen": true`. `GET /api/models/inventory` returns `resolvedOllamaModel: "qwen3.5:4b"`. Restart the server: the picker still shows Qwen3.5 4B.
5. Choose the Automatic option, Save. The file has neither key; the picker reads `Automatic (some:tag)`. Set the Analyzer engine to "OpenAI-compatible endpoint": the Automatic option disappears, the "Pick an endpoint model" line shows, and Save does nothing. Set the engine back to Local.
6. A build without this change. Choose "Qwen3.5 4B" again and Save, then stop the new server. Create a detached worktree at `c895a7a5` (`git worktree add --detach ../wt-5127-older c895a7a5`), never the primary checkout. Junction `node_modules` and `server/node_modules` into it, give it its own `PORT`, `LOCAL_TTS_PORT` and a scratch `WORKSPACE_DIR` in `server/.env`, set `DISABLE_AUTOSTART_SIDECAR=1`, and the same `USER_SETTINGS_FILE`. Start its server.
   - `GET /api/user/settings` there returns `displayName: "Scratch"` (proof it parsed the file rather than falling back to defaults).
   - `PUT /api/user/settings` there with `{"displayName":"Scratch 2"}`. The file now holds `"defaultAnalysisModel": "qwen3.5:4b"` and no `defaultAnalysisModelChosen`.
   - Stop it, start the new build. The picker reads `Automatic (some:tag)` and `displayName` is `Scratch 2`. This is the accepted loss of a deliberate factory pick.
   - Remove the detached worktree.

### On-box acceptance

**One row is owed, in Group B (real Ollama, no TTS sidecar). Task 9 adds it.** What only hardware can show: with nothing chosen, the analysing view warms the model the server will actually run, Start becomes enabled, and the run uses that model, for an env value, for an Advanced Settings value saved without a reload, for a model named without a tag, and for the Gemini rules with a real key. The walkthrough above cannot reach a run at all, and the unit tests judge the gate against a mocked Ollama. The row does not block the merge; recording it does.

## Release notes

`docs/release-notes-next.md` (technical):

> - **`OLLAMA_MODEL`, `GEMINI_MODEL` and the Advanced Settings analysis models now apply when no analysis model is chosen** (#5127, PR #NNNN). `defaultAnalysisModel` is nullable: `GET /api/user/settings` returns `null` until a model is picked, plus a read-only `automaticAnalysisModel` (what `null` resolves to for the saved engine; absent for the OpenAI-compatible engine). `PUT` accepts `null` to clear the choice; an empty string is a 400, and so is `null` under the OpenAI-compatible engine. Order, for the Ollama tag and for the Gemini model alike: a chosen model, then the env var, then the Advanced Settings override, then the shipped default. With nothing chosen the browser sends no `model` on a run and the server resolves it when the request arrives. Before, the factory `qwen3.5:4b` filled the field on every read and shadowed `OLLAMA_MODEL` and the override, the UI sent it as a per-run pick, and a picked Gemini model was ignored by runs that sent no model. A settings file holding `qwen3.5:4b` from before this change is read as "not chosen"; pick the model again in Model Manager to pin it against `OLLAMA_MODEL`. `null` is never written to the file, so other builds sharing it keep reading it; a chosen model is written with a disk-only `defaultAnalysisModelChosen` key. An `OLLAMA_MODEL` or Advanced Settings Ollama model without a tag (`llama2`) now resolves as `llama2:latest`, so the browser treats it as the local model it is. Known limits: a deliberate pick of `qwen3.5:4b` is forgotten when a build without this change rewrites the shared settings file; a browser tab left open across the upgrade pins `qwen3.5:4b` on its next Model Manager save until it is reloaded.

`RELEASE_NOTES.md` (user-facing):

> - **The Analysis model can be left on Automatic.** Automatic uses your server's configured model and tells you which one that is. Pick a model yourself and Castwright uses exactly that one.

## Out of scope

- **A chosen model is still sent with a UI run and stamped `run-pick`.** Round 2 decision 1 covers "nothing chosen" only. Sending nothing for a chosen model too would change behaviour when the saved engine and the chosen model disagree (today the model's own engine wins because it is sent). Not part of this plan; its own issue if wanted.
- A chosen `defaultAnalysisModel`, a per-run pick or a per-phase model without a colon: the grammar reads it as a Gemini id and it stays one.
- The `analyzer.personaGeneration.localModel` knob's bare tags.
- Broadcasting account settings to other tabs, or refreshing them on any trigger other than a config write.
- A sign on the Advanced Settings model rows that a chosen model is overriding them.
- Removing a stale `qwen3.5:4b` from the file on read.
- `schemaVersion`, `sidecarUrl`, and anything else in plan 299.
- Retrofitting `defaultTtsModelKeyExplicit` to this pattern.
- Treating `gemini-3.1-flash-lite` (the pre-`v1.14.0` factory value) as not chosen.
- The fallback target's, cloud escalation's and the eval tool's Gemini model.
- The override badge's wording.

## Open questions

None for the owner. Rounds 1 to 3 settled every question this plan raised; the choices the plan made on its own are listed under "Choices this plan makes that the owner can still overrule".

What is still unsettled is factual, not a decision: the items under "Not verified", first among them the names plan 299 will leave in the code.

## Findings made in passing

Reported, not fixed here unless a task says so.

1. The UI sends the factory model as a per-run pick on every ordinary analysis (layer 2 above). Fixed by Task 2.
2. Engine `gemini` ignored the picked model on runs that sent none (layer 3). Fixed by Task 6, by owner decision.
3. `setDefaultAnalysisModel` (`src/store/account-slice.ts:186-188`) has no caller. Removed in Task 2.
4. `server/src/config/registry.ts:1115` cites "`server/.env.example` (line 23)" for the `OLLAMA_MODEL` line; it is at `:28` (hand-written) and `:582` (generated). Rewritten in Task 8.
5. The OpenAPI description of `defaultAnalysisModel` (`openapi.yaml:6398-6402`) calls it "seed-only" and cites `MODEL_OPTIONS`; the server has read it for routing since #3084. Rewritten in Task 2.
6. An `OLLAMA_MODEL` with no colon (for example `llama2`) is classified as a Gemini id by the shared model-id rule, so the analysing view would display and gate it as a cloud run while the server runs it on Ollama. Fixed by Task 5, by owner decision (round 3, 9). A colon-less model typed into the picker field, a per-run pick or a phase model is still read as Gemini; not fixed, no issue filed.
7. Account settings are fetched once per boot and never refreshed by a config write (`src/components/layout.tsx:636-639`, `src/store/config-slice.ts:46-76`), so the read-only effective fields already on that response (`ollamaUrl`, `analyzerPhase0Model`, `analyzerPhase1Model`, `analyzerPhase1MinLagChapters`) go stale after an Advanced Settings save today. Task 2's refetch fixes that as a side effect; declare it in the PR body.

## Not verified

1. That every release from `v1.14.0` on drops unknown keys and writes the factory model back. Observed on `c895a7a5` only.
2. Which frontend unit tests change when `ui.selectedModel` becomes nullable and `FRONTEND_ACCOUNT_DEFAULTS.defaultAnalysisModel` becomes `null`. Tasks 2 and 3 use the full `npm test` as acceptance, not a list.
3. That the four config thunks can dispatch `fetchAccountSettings` without a test harness that mounts `config-slice` alone breaking. `account-slice.ts` does not import `config-slice.ts` (its imports were read); the test harnesses were not.
4. That `src/views/generation.tsx` sends a model on any request. Its two uses at `:778-779` and `:1154-1155` are display snapshots; the request calls nearby were not read.
5. Whether the residency gate in test (c) of Task 2 can be driven from the existing analysing test harness without new mocks.
6. Whether a visual baseline covers the Model Manager or the first-run Defaults step. `e2e/responsive/visual.spec.ts` was grepped for `models`, `setup` and `account` and showed no match; it was not read in full.
7. The names of the test files that tasks point at by `git grep` (the step-defaults test, the `selectAnalyzer` and preflight tests, the script-review test, the registry help test).
8. That `analyzer-endpoints.test.ts`'s classification of model-id fields (`server/src/workspace/analyzer-endpoints.ts:73-78`) still recognises the field once its zod type is nullable. Task 7's full server run will show it.
9. Every consumer of `AnalyzerEndpointMissingError.reason`. `git grep "not-an-endpoint"` found `errors.ts`, `index.ts`, `capabilities.ts:250` and `failure-taxonomy.ts`; a frontend mapping keyed on the reason was not searched for beyond that grep over `src`.
10. That `DISABLE_AUTOSTART_SIDECAR=1` alone keeps the other build in walkthrough step 6 from touching a sidecar (taken from plan 299's walkthrough, which lists the same doubt).
11. That `GET /api/models/inventory` is the mounted path of `modelsInventoryRouter.get('/inventory')` (`server/src/routes/models-inventory.ts:580`).
12. The exact shape of a Group B register row and of its live-view markup; Task 9 says to copy the newest one.
13. **Everything this plan says about plan 299's code.** It was read from `docs/features/299-nullable-sidecar-url.md`; the code did not exist. The table under "Ordering with plan 299" gives a check for each name.
14. **That Ollama lists a model pulled as `llama2` under the name `llama2:latest` in `/api/tags` and `/api/ps`, and accepts `llama2:latest` in `/api/chat` for it.** Supported by the repo's fixtures and comments (`server/src/analyzer/ollama-digest.test.ts:29-35`, `server/src/routes/models-inventory.ts:128-133`, `src/lib/models.ts:119-123`), which are themselves written from that assumption. Ollama's documentation was not re-read and no daemon was queried. The on-box row's criterion 5 checks it.
15. That Ollama accepts a digest reference (`name@sha256:…`) at all. The rule passes it through as typed either way.
16. That no caller compares the resolved Ollama model with a saved string by plain equality. The per-model maps named in "A colon-less Ollama tag" were read; the 10 call sites of `getResolvedOllamaModel()` were listed, not each read to the end.
17. That the keep-alive lookup and the config route have test files where Task 5's two pins fit; the task finds them by `git grep`.
18. This revision has not had an `assumption-checker` pass of its own.

## Ship notes

(Filled in when status flips to `stable`.)
