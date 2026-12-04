---
status: draft
shipped: null
owner: null
---

# Analysis model precedence: "not chosen" becomes a value `defaultAnalysisModel` can hold (#5127)

> Status: draft (design for #5127; the owner's decision of 2026-12-04 applied; no code yet)
> Key files: `server/src/config/ollama-resolved.ts`, `server/src/workspace/user-settings.ts`, `server/src/routes/user-settings.ts`, `server/src/config/registry.ts`, `openapi.yaml`, `src/lib/api-types.ts` (generated), `src/lib/models.ts`, `src/lib/account-defaults.ts`, `src/store/ui-slice.ts`, `src/components/model-settings-form.tsx`, `src/components/setup/step-defaults.tsx`, `src/lib/api.ts` (mock), `server/.env.example`
> URL surface: Admin → Model Manager → Defaults for new books → "Analysis model"; the first-run Defaults step
> OpenAPI ops: `GET /api/user/settings`, `PUT /api/user/settings`

Issue: #5127. Found while planning #2639 (`docs/features/299-nullable-sidecar-url.md`).

**Owner decision (2026-12-04), binding.**

1. No analysis model chosen in the Account view: `OLLAMA_MODEL` wins, then the `analyzer.ollama.model` Advanced Settings override, then the registry default. The factory `defaultAnalysisModel` counts as not chosen.
2. A model chosen in the Account view beats both.

("Account view" is the issue's name for the "Analysis model" picker, which today lives in Admin → Model Manager.)

All `file:line` citations are against `origin/main` at `c895a7a5`. `server/src/workspace/user-settings.ts` changes often and plan 299's chain will move its lines; an implementer re-anchors by symbol name where a line has moved.

## The bug, observed

Run on 2026-12-04 at `c895a7a5`, with `USER_SETTINGS_FILE` pointing at a scratch file, by a throwaway Vitest test (not committed) that printed what `getResolvedOllamaModel()` returned:

```
cold cache, OLLAMA_MODEL=some:tag -> some:tag
cache seeded with DEFAULT_USER_SETTINGS, OLLAMA_MODEL=some:tag -> qwen3.5:4b
after readUserSettings() of {displayName}, defaultAnalysisModel = qwen3.5:4b , resolver -> qwen3.5:4b
after readUserSettings() with no file, resolver -> qwen3.5:4b
defaults + override analyzer.ollama.model=override:tag, no env -> qwen3.5:4b
```

So the issue is confirmed: once settings are loaded, `OLLAMA_MODEL` and the `analyzer.ollama.model` override are unreachable for a user who never picked a model.

Two more facts were checked the same way, because the design rests on them:

- A writer on current `main` (which is "an older build" once this ships) drops a key its schema does not know and writes the factory model back: a file `{displayName, defaultAnalysisModelChosen: true, schemaVersion: 2}` came back from `writeSetupCompletedAt` with `defaultAnalysisModel: "qwen3.5:4b"`, `schemaVersion: 2`, and no `defaultAnalysisModelChosen`.
- Current `main` reading a file with `"defaultAnalysisModel": null` loses the whole file to defaults (`displayName` came back as `Castwright`). So `null` must never be written to disk.

## The problem, in the code

There are two layers. The issue names the first; the second was found while tracing every reader.

**Layer 1: the server resolver.** `getResolvedOllamaModel` (`server/src/config/ollama-resolved.ts:42-55`) returns the cached `defaultAnalysisModel` when it looks like an Ollama tag (contains `:` and is not an endpoint id), and only otherwise resolves the `analyzer.ollama.model` knob (env `OLLAMA_MODEL`, then the saved override, then the registry default). The field is a required non-empty string (`server/src/workspace/user-settings.ts:293`) whose factory value is `'qwen3.5:4b'` (`:477`), and every read fills missing keys from the defaults before parsing (`deriveSettingsFromRaw`, `:1202-1216`). So the field always holds a tag. `getCachedDefaultAnalysisModelIfSet` (`:1452-1460`) covers only the window before the first read.

**Layer 2: the frontend sends the factory model on every run.** `ui.selectedModel` starts as `DEFAULT_MODEL` (`src/store/ui-slice.ts:221`; `src/lib/models.ts:107`) and is re-seeded from `account.defaultAnalysisModel` whenever settings load or save (`applyAccountDefaults`, `src/store/ui-slice.ts:597-607`). The analysing view sends it as the request's `model` unless a per-phase split is active (`src/views/analysing.tsx:458`, `:644`). On the server a request `model` is a run pick that beats every saved setting (`resolvePhaseModelSelection`, `server/src/analyzer/select-analyzer.ts:95-106`; `selectAnalyzer`, `server/src/analyzer/index.ts:145`). So for an ordinary analysis started from the UI the resolver is never reached: the request names `qwen3.5:4b`. Fixing layer 1 alone would fix the health check, the model inventory, persona generation and the fallback target, and leave book analysis on the factory model.

## The mechanism, and why

**Chosen:** `defaultAnalysisModel` becomes `string | null` in memory and on the wire. `null` means nobody chose. On disk "not chosen" is an absent key, and a chosen model is written with a companion disk-only key, `defaultAnalysisModelChosen: true`. A read turns the factory model without that key into "not chosen". The server reports what "not chosen" resolves to in a new read-only field, `automaticAnalysisModel`, and the frontend seeds its per-run model from it.

**What was weighed.**

| Option | What it is | Verdict |
|---|---|---|
| A. Plan 299's mechanism unchanged | Nullable field, `schemaVersion` stamp, and a reserved spelling so a deliberate factory choice is stored differently from what an older build writes back | Does not fit. A URL has a second spelling of the same address (`http://localhost:9000/`). A model tag does not: the tag is compared by equality in the curated catalog, the keep-alive and capability maps, the Ollama health check and the pickers, so `qwen3.5:4b` has no alias that every reader treats as the same model. |
| B. Compare with the factory value at read time, nothing else | The resolver treats `qwen3.5:4b` as "not chosen" | Smallest change, but a user who deliberately picks the factory model while `OLLAMA_MODEL` names another gets the env model. That breaks decision 2, and it is the hole the #2635 interim left for `sidecarUrl`. It also leaves the frontend unable to show or return to "not chosen". |
| C. A flag only (`defaultAnalysisModelExplicit`, like `defaultTtsModelKeyExplicit`), field stays a string | "Chosen" is `flag || value differs from factory` | Works on disk, but the in-memory field still holds a factory value that is not a choice, so every future reader can repeat this bug. The wire still needs a "not chosen" value for the picker. |
| D. Nullable field + factory comparison on read + a disk-only marker (chosen) | Below | Type-checked "not chosen" for every reader; older builds' rewrites are harmless by construction; a deliberate factory pick is storable. Costs one disk-only key. |

**Why D needs no `schemaVersion`.** Plan 299 uses the stamp to tell an old file from a new one, because the two get different rules. Here one rule covers both: the factory model without the marker is "not chosen", whatever the stamp says. A file from before this change that holds `qwen3.5:4b` is read as not chosen (decision 1 says the factory value counts as not chosen), and a file an older build rewrote looks the same and is read the same way.

**Ordering with plan 299 (#2639, chain #5135-#5143 on `fix/server-2639-nullable-sidecar-url`).** The two changes do not depend on each other and do not share a version number: this plan does not read, write or bump `schemaVersion`. They do edit the same files (`user-settings.ts`, `routes/user-settings.ts`, `openapi.yaml`, `model-settings-form.tsx`, `account-defaults.ts`, the mock in `src/lib/api.ts`). Recommended order: start this chain after the #2639 PR has merged, and cut the branch from `main` then. If the owner runs this first instead, nothing in the design changes; the #2639 branch rebases. One name differs depending on the order, and every task that needs it says so: the function all six settings writers pass their object through before writing is `withUnarchivedEntries` at `c895a7a5` (`user-settings.ts:1046-1063`) and `toDiskShape` once plan 299's Task 1 has merged. This plan calls it "the disk-shape function". Check with `git grep -n "function toDiskShape\|function withUnarchivedEntries" -- server/src/workspace/user-settings.ts`.

## The new contract

1. **Type.** `defaultAnalysisModel: string | null` in the stored settings, in `UserSettings` (still under `required`, now `nullable: true`) and in `UserSettingsPatch` (`nullable: true`).
2. **Meaning.** `null`: nobody chose an analysis model. A string: that model was chosen in a picker, the factory model included.
3. **The Ollama tag** (`getResolvedOllamaModel`). Highest first:
   1. the chosen model, when it is a string shaped like an Ollama tag (contains `:` and is not an `openai:<endpoint>::<model>` id);
   2. `OLLAMA_MODEL`;
   3. the saved `analyzer.ollama.model` override;
   4. the registry default.

   Steps 2-4 are the knob's own chain (`resolveKnob`), unchanged, including the existing rule that an endpoint id found there falls back to the registry default (`ollama-resolved.ts:52-54`). A per-request `model` still beats all four.

   | Stored model | `OLLAMA_MODEL` | Override | Ollama tag |
   |---|---|---|---|
   | `null` | unset | unset | `qwen3.5:4b` (registry default) |
   | `null` | `some:tag` | unset | `some:tag` |
   | `null` | unset | `override:tag` | `override:tag` |
   | `null` | `some:tag` | `override:tag` | `some:tag` |
   | `gemma3:12b` (chosen) | `some:tag` | `override:tag` | `gemma3:12b` |
   | `qwen3.5:4b` (chosen deliberately) | `some:tag` | `override:tag` | `qwen3.5:4b` |
   | `openai:lab::m` (chosen endpoint) | `some:tag` | unset | `some:tag` (unchanged: an endpoint id is never an Ollama tag) |

4. **New read-only response field `automaticAnalysisModel`** on `GET`/`PUT /api/user/settings`: the model "not chosen" resolves to for the saved `analysisEngine`, whether or not a model is chosen. Engine `gemini`: the `analyzer.gemini.model` knob. Any other engine: steps 2-4 above. It is NOT in `UserSettings.required`, so existing `UserSettings` literals in frontend tests keep compiling, exactly like `resolvedTtsModelKey` (`openapi.yaml:6427`). It is never stored; a `PUT` that sends it is ignored like any unknown key.
5. **PUT.** `{ "defaultAnalysisModel": null }` clears the choice. A string is stored as sent and counts as chosen. An empty string is a 400 (`min(1)` is kept; the `ZodError` maps to 400 at `server/src/routes/user-settings.ts:231-233`). Omitting the key leaves the stored value alone (the `sentKeys` merge, `user-settings.ts:1540-1547`). Verified in the probe above: under zod 4 a `.nullable()` field under `.partial()` keeps `null`, rejects `''`, and leaves an omitted key out.
6. **The frontend's model in effect** is `defaultAnalysisModel ?? automaticAnalysisModel ?? DEFAULT_MODEL`, through one helper. It seeds `ui.selectedModel`, so an ordinary run sends the automatic model when nothing is chosen.
7. **What does not change.** A per-run pick, the per-phase models and their env pins, `analysisEngine`, and how an endpoint or Gemini id is routed.

## On-disk shape and the older-build case

"Older build" means any build without this change that shares the per-user settings file: a sibling worktree on an older branch, or a rolled-back install.

**Rule 1: no writer writes `defaultAnalysisModel: null`.** "Not chosen" is the key being absent. Reason: an older build's schema is the non-nullable string; it fails the whole-object parse on `null`, falls back to defaults for every setting, and its next write persists those defaults over the user's file (observed above).

**Rule 2: a chosen model is written with `defaultAnalysisModelChosen: true`; a not-chosen file has neither key.** The marker exists only on disk. It is not in the zod schema, not in memory and not in the API. The disk-shape function derives it from the model on every write.

**Rule 3: on read, before the defaults are merged in:**

| `defaultAnalysisModel` in the file | `defaultAnalysisModelChosen` | In memory |
|---|---|---|
| absent | any | `null` |
| not a string, or `''` | any | `null` |
| exactly `qwen3.5:4b` | not `true` | `null` (an older build, or a file from before this change, filled it in) |
| exactly `qwen3.5:4b` | `true` | `'qwen3.5:4b'` (chosen) |
| any other string | any | that string (chosen) |

The read changes memory only. It does not rewrite the file: the next write by this build puts the file in the Rule 1-2 shape anyway, and a stale `qwen3.5:4b` on disk harms nothing in the meantime.

**What each side does with the other's file.**

| File state | Older build reads it as | Older build then writes | This build reads that as |
|---|---|---|---|
| not chosen (key absent) | `qwen3.5:4b` (its default) | `qwen3.5:4b`, no marker | not chosen. Correct. |
| chosen `gemma3:12b` + marker | `gemma3:12b` | `gemma3:12b`, marker dropped | chosen `gemma3:12b`. Correct. |
| chosen `qwen3.5:4b` + marker | `qwen3.5:4b` | `qwen3.5:4b`, marker dropped | not chosen. **The one loss.** |

**The one loss, stated plainly.** A deliberate pick of the factory model is forgotten when an older build rewrites the file. It matters only while `OLLAMA_MODEL` or the `analyzer.ollama.model` override names a different model; otherwise "not chosen" resolves to the same `qwen3.5:4b`. The user picks it again once. Nothing can close this without a second spelling of the tag (option A), which does not exist.

**Why the factory string is a constant, not the registry default.** The comparison is with what older builds fill in, `'qwen3.5:4b'`. If a later release changes the shipped default, this constant keeps its value (older builds still write the old one) and the new default is added beside it. Because the marker is written for every chosen model, not only the factory one, that later change needs no migration.

**Not covered.** Releases `v1.0.0` to `v1.13.0` shipped the factory value `gemini-3.1-flash-lite` (checked per tag). A file one of them wrote, or writes after a rollback that far, holds that string and is read as a chosen Gemini model, as it is today. It has no colon, so it never shadowed `OLLAMA_MODEL` and is outside this issue.

## Every reader of `defaultAnalysisModel`

Found with `git grep -n "defaultAnalysisModel"` over `server/src`, `src`, `apps`, `scripts`, `e2e` and `openapi.yaml` at `c895a7a5`. `apps/` (the Android companion), `scripts/` and `e2e/` have no reader of the field; `e2e/analyzer-endpoints.spec.ts:51-54` drives the picker by test id and keeps working.

**Server.**

| Reader | Today | With "not chosen" (`null`) |
|---|---|---|
| `config/ollama-resolved.ts:42-46` `getResolvedOllamaModel` | prefers the field when tag-shaped | skips to `OLLAMA_MODEL` → override → default. This is the fix. Its callers need no change: `analyzer/index.ts:145`, `:278`; `analyzer/preflight.ts:31`; `analyzer/fallback-target.ts:48`; `analyzer/voice-style.ts:116`; `routes/models-inventory.ts:539`, `:594`; `routes/ollama-health.ts:165`, `:502`; `routes/setup-readiness.ts:174`. |
| `workspace/user-settings.ts:1458` `getCachedDefaultAnalysisModelIfSet` | raw cached value, `undefined` before the first read | also returns `null`; kept, its comment rewritten (its stated reason, a default with a colon, is gone) |
| `analyzer/index.ts:120` `selectAnalyzer`, engine `openai` | `opts.model ?? settings.defaultAnalysisModel`, parsed as an endpoint id | `?? getAutomaticAnalysisModel('openai')`, a non-endpoint tag, so the existing `not-an-endpoint` refusal names a model, as it does today for engine `openai` with a tag saved |
| `analyzer/index.ts:137` `selectAnalyzer`, engine `local` | refuses a saved endpoint id | `null` is not an endpoint id: no refusal |
| `analyzer/preflight.ts:29` `engineDefaultModelId`, engine `openai` | returns the field | same fallback as `index.ts:120` |
| `routes/setup-readiness.ts:47` `defaultEndpointConfigured` | parses the field as an endpoint id | `null` → `false` |
| `workspace/analyzer-endpoints.ts:68`, `:78` endpoint-delete references | lists the field when it names the endpoint | type becomes `string | null`; `null` names no endpoint |
| `routes/user-settings.ts:94-134` `envDerived` | spreads the stored value into the response | returns `null`, plus `automaticAnalysisModel` |

**Frontend.**

| Reader | Today | With "not chosen" (`null`) |
|---|---|---|
| `store/ui-slice.ts:597-607` `applyAccountDefaults` | seeds `ui.selectedModel` from the field | seeds from the model in effect, so the request names the automatic model |
| `components/model-settings-form.tsx:146`, `:179`, `:222`, `:253`, `:287-292`, `:358` | picker value, dirty check, save payload, "both phases run on" label | picker shows `Automatic (<model>)`; save sends `null`; the label names the model in effect |
| `components/setup/step-defaults.tsx:38`, `:56`, `:103`, `:171` | first-run picker; a pick saves at once | same `Automatic (<model>)` option; picking it saves `null` |
| `components/settings/analyzer-endpoints-section.tsx:352` | writes a chosen endpoint model | unchanged: it only writes a choice |
| `components/settings/analyzer-request-controls.tsx:23` | "current model" for the reasoning rows | the model in effect |
| `components/analyzer-model-override-badge.tsx:22` | compares the per-run pick with the saved default; "Reset to default" | compares with, and resets to, the model in effect |
| `components/analysing/phase-model-chip.tsx:73` | fallback when `ui.selectedModel` is empty | the model in effect |
| `views/analysing.tsx:430`, `:473-474`, `:648`, `:652` | fallback for a blank phase model | the model in effect |
| `views/manuscript.tsx:880` | script-review model | the model in effect |
| `lib/models.ts:107` `DEFAULT_MODEL` | the frontend default field | a literal `'qwen3.5:4b'`: the seed before settings load |
| `lib/account-defaults.ts:47` | `'qwen3.5:4b'` | `null` |
| `lib/api.ts:7605-7611`, `:8229`, `:8246`, `:8399` (mock) | in-memory copy seeded from the frontend defaults | `null`, plus `automaticAnalysisModel: 'qwen3.5:4b'`; the mock PUT already passes `null` (it filters only `undefined`) |
| `store/account-slice.ts:186-188` `setDefaultAnalysisModel` | no caller (`git grep "setDefaultAnalysisModel(" -- src` finds only the form's local state setter) | removed in Task 2 |
| `views/upload.tsx:40`, `routes/index.tsx:1310`, `views/generation.tsx:451`, the two analyzer-guard hooks | read `ui.selectedModel` | no change; correct through the seed |

## Choices this plan makes that the owner can still overrule

1. **A disk-only marker key (`defaultAnalysisModelChosen`).** The owner rejected a disk-only marker in plan 299's first draft, where `schemaVersion` could do the job. Here it cannot (see "Why D needs no `schemaVersion`" and option A). Without the marker the choice is between "a deliberate factory pick cannot be stored" and "an older build's rewrite reads as a pick".
2. **The picker option reads `Automatic (<model label>)`,** matching plan 299's `Automatic (…)` hint for the voice engine URL.
3. **Choosing Automatic leaves the Analyzer engine setting alone.** Automatic means "the default model for the saved engine". With engine `gemini` it shows the `GEMINI_MODEL` knob's model.
4. **The first-run Defaults step gets the same Automatic option** and shows it for a fresh install, where it used to show the factory model preselected.
5. **The read does not rewrite the file** to remove a stale factory model.
6. **The new field is named `automaticAnalysisModel`** and is reported even when a model is chosen, so the picker can always say what Automatic would give.
7. **The override badge keeps its wording** ("overrides your saved default (X)") when X is the automatic model.
8. **`gemini-3.1-flash-lite` (the factory value before `v1.14.0`) stays a choice** ("Not covered" above).

## Benefit / Rationale

- **User:** `OLLAMA_MODEL` and the Advanced Settings Ollama model work for someone who never picked a model, for book analysis as well as the background paths. Someone who picks a model in the picker gets that model whatever the env says. The picker shows which model Automatic means.
- **Technical:** "not chosen" is a value the type forces every reader to handle, so the next reader cannot repeat the bug.
- **Architectural:** the same shape as plan 299 on the wire (`null` plus a read-only resolved field), with no file-version coupling between the two.

## Architectural impact

- **New seams:** `getAutomaticAnalysisModel(engine)` in `config/ollama-resolved.ts`; `normalizeAnalysisModelChoice(raw)` and the constant for the older-build fill in `workspace/user-settings.ts`; the marker step in the disk-shape function; response field `automaticAnalysisModel`; frontend helper `effectiveAnalysisModel(account)`.
- **Invariants preserved:** OpenAPI stays the type source (`src/lib/api-types.ts` is regenerated, never hand-edited); the `server/src/gpu/` import rule is untouched; `config/ollama-resolved.ts` stays a leaf that imports from `resolver.ts`, `registry.ts`, `user-settings.ts` and `model-id.ts` only (`ollama-resolved.ts:1-18`); no direct env read is added (`direct-env-reader-guard`).
- **Migration:** none on disk. The read rule covers old files.
- **Reversibility:** rolling back to the previous build is safe for the file (Rule 1); rolling forward again reads what the older build wrote as "not chosen".

## Invariants to preserve

1. No writer write holds `defaultAnalysisModel: null`; "not chosen" on disk is an absent key.
2. Every writer write of a chosen model carries `defaultAnalysisModelChosen: true`; no writer write carries the marker without a string model.
3. `defaultAnalysisModelChosen` never appears in a settings object in memory or in an API response.
4. After a read, the in-memory `defaultAnalysisModel` is `null` or a non-empty string, and is `'qwen3.5:4b'` only when the file carried the marker or this process wrote it.
5. `getResolvedOllamaModel` never compares the stored model with a factory value; it reads `null` or a string.
6. `automaticAnalysisModel` is never put in a picker's value or sent in a `PUT`.
7. The frontend reads the model in effect only through `effectiveAnalysisModel`; the two pickers are the only readers of the raw field.

## Task breakdown

One branch, one PR: `fix/server-5127-analysis-model-precedence`, title `fix(server,frontend): let OLLAMA_MODEL and the Ollama model override apply when no analysis model is chosen (#5127)`, body `Closes #5127`. Multi-scope, so review depth is `high`.

Each task is one commit: one change, its tests, and its mutation check (apply the mutation, run the named test, paste the failing output into the task's report, restore, see green; the commit holds only the restored code). Tasks run in this order. Every commit leaves `npm run typecheck` green and a working app: the frontend learns to hold `null` (Task 2) before the server returns it (Task 4).

### Global constraints (every task, every implementer and reviewer run)

- **The real settings file is never touched.** Before and after every run take the sha256 of the real `~/.castwright/user-settings.json` (PowerShell: `Get-FileHash $HOME\.castwright\user-settings.json -Algorithm SHA256`). The two must match; a mismatch fails the run and is reported.
- **Every manual server start sets `USER_SETTINGS_FILE`** to a scratch file first.
- **Tests** run under `server/src/test-setup.ts:16-19`, which points `USER_SETTINGS_FILE` at a temp file before any module loads; tests use `USER_SETTINGS_PATH` from the module and never build a home-directory path.
- **The disk-shape function** is `toDiskShape` if `git grep -n "function toDiskShape" -- server/src/workspace/user-settings.ts` prints a line (plan 299 merged), otherwise `withUnarchivedEntries`.
- Server test command form: `npm --prefix server run test -- <path relative to server/>`. Frontend: `npm test -- <path>`.
- Work only in the implementation worktree. Do not edit the primary checkout.

### Task 1. The reproducing test: one test per precedence tier

*Benefit (technical):* the bug is pinned by a test that fails for the stated reason before any code changes, and each tier of the decided precedence has its own test.

- **Background.** `getResolvedOllamaModel` (`server/src/config/ollama-resolved.ts:42-55`) returns the cached `defaultAnalysisModel` whenever it is tag-shaped. The settings cache always holds at least the factory `'qwen3.5:4b'` once warm (`server/src/workspace/user-settings.ts:477`, `:1202-1216`), so `OLLAMA_MODEL` and the `analyzer.ollama.model` override never apply. The existing tests in `server/src/config/ollama-resolved.test.ts` avoid the bug by resetting the cache or seeding `defaultAnalysisModel: ''`.
- **What:** a new file `server/src/config/ollama-resolved.precedence.test.ts`. No production code changes. Each test deletes `OLLAMA_MODEL` first and restores the env and calls `_resetUserSettingsCache()` afterwards. Seed the cache with `_setUserSettingsCacheForTest` (`user-settings.ts:2194`). Tests marked "fails today" are written with `it.fails(...)`: the body asserts the wanted behaviour, and Vitest passes the test while the assertion fails.
  - P1 (fails today): cache seeded with `{ ...DEFAULT_USER_SETTINGS }`, `OLLAMA_MODEL=some:tag` → `some:tag`.
  - P2 (fails today): defaults plus `configOverrides: { 'analyzer.ollama.model': 'override:tag' }`, no env → `override:tag`.
  - P3 (fails today): defaults, env `some:tag` and the override `override:tag` → `some:tag`.
  - P4: defaults, no env, no override → the knob's registry default (`getKnob('analyzer.ollama.model')!.default`).
  - P5: `defaultAnalysisModel: 'gemma3:12b'`, env and override both set → `gemma3:12b`.
  - P6 (fails today), through a real read: write `{ "displayName": "Scratch" }` to `USER_SETTINGS_PATH`, reset the cache, `await readUserSettings()`, `OLLAMA_MODEL=some:tag` → `some:tag`. Remove the file afterwards.
  - P7, the deliberate factory pick, through the real writer and a real re-read: `await writeUserSettings({ defaultAnalysisModel: 'qwen3.5:4b' })`, reset the cache, `await readUserSettings()`, `OLLAMA_MODEL=some:tag` → `qwen3.5:4b`. It passes today for the wrong reason and must still pass after Task 4; it is the test that catches a fix that only compares with the factory value.
- **Mutation check:** change P1's `it.fails` to `it`, run the file, and paste the failure (expected `some:tag`, received `qwen3.5:4b`). Restore `it.fails`.
- **Acceptance:**
  - `npm --prefix server run test -- src/config/ollama-resolved.precedence.test.ts` passes with 7 tests.
  - `git status` shows only the new test file.
  - The pasted failure names `qwen3.5:4b` as the received value.
- **Key files:** `server/src/config/ollama-resolved.precedence.test.ts` (new); read-only: `server/src/config/ollama-resolved.ts`, `server/src/config/ollama-resolved.test.ts`, `server/src/workspace/user-settings.ts`.
- **NOT in scope:** any production code; editing `ollama-resolved.test.ts`.

### Task 2. The wire contract, and a frontend that reads the model in effect

*Benefit (user / technical):* the client can hold "not chosen", show it, return to it, and seed a run from the automatic model, before the server starts sending `null`.

- **Background.** The server will return `defaultAnalysisModel: null` from Task 4 on. Today the frontend treats the field as a string everywhere: the Model Manager form keeps it in a `<select>` value and sends it on every save (`src/components/model-settings-form.tsx:146`, `:253`, `:287`), and `applyAccountDefaults` seeds `ui.selectedModel` from it only when it is truthy (`src/store/ui-slice.ts:605-607`), so with `null` the per-run model would stay on the literal `qwen3.5:4b` and every UI run would still send that as the request `model`. After this task, and against the unchanged server (which still returns a string and no `automaticAnalysisModel`), the app behaves as before.
- **What:**
  - `openapi.yaml`: `UserSettings.defaultAnalysisModel` (`:6396-6402`) gets `nullable: true` and this description: "The analysis model chosen in the Analysis model picker, or null when none was chosen. Null means the server resolves the model: for the local engine OLLAMA_MODEL, then the analyzer.ollama.model Advanced Settings override, then the shipped default. A chosen model beats those. See automaticAnalysisModel." New property `automaticAnalysisModel` (`type: string`, `readOnly: true`, NOT in `required`): "READ-ONLY. The model used when defaultAnalysisModel is null, for the saved analysisEngine. Reported whether or not a model is chosen. Never stored; ignored on PUT." `UserSettingsPatch.defaultAnalysisModel` (`:6885`) becomes `{ type: string, nullable: true }`. In the `ollamaUrl` description (`:6473-6474`) the last sentence becomes: "The Ollama model tag is the chosen `defaultAnalysisModel` when it has Ollama shape (contains ':'), otherwise the analyzer.ollama.model knob." Run `npm run openapi:types` and commit `src/lib/api-types.ts`.
  - `src/lib/account-defaults.ts:47`: `defaultAnalysisModel: null`; rewrite the comment above it (the lockstep rule now concerns `analysisEngine` only). Add `export const FALLBACK_ANALYSIS_MODEL = 'qwen3.5:4b';` with a one-line comment: the model assumed before settings load.
  - `src/lib/models.ts:107`: `DEFAULT_MODEL = FALLBACK_ANALYSIS_MODEL`. Add `export function effectiveAnalysisModel(account: { defaultAnalysisModel?: string | null; automaticAnalysisModel?: string }): string` returning `account.defaultAnalysisModel || account.automaticAnalysisModel || DEFAULT_MODEL`.
  - `src/store/ui-slice.ts:597-607`: the payload type takes `defaultAnalysisModel: string | null` and `automaticAnalysisModel?: string`; when `!s.selectedModelExplicit`, set `s.selectedModel = effectiveAnalysisModel(payload)`.
  - Readers moved onto `effectiveAnalysisModel(s.account)`: `src/components/settings/analyzer-request-controls.tsx:23`, `src/components/analyzer-model-override-badge.tsx:22`, `src/components/analysing/phase-model-chip.tsx:73`, `src/views/analysing.tsx:430`, `src/views/manuscript.tsx:880`. Keep each site's existing defensive optional chaining.
  - `src/components/model-settings-form.tsx`: local state is `account.defaultAnalysisModel ?? ''` (`:146`, `:179`). The `<select>` (`:285-305`) gets a first `<option value="">` reading `Automatic (<label>)`, where the label is `analyzerModelLabel(account.automaticAnalysisModel, account.analyzerCatalog)`, or plain `Automatic` when `automaticAnalysisModel` is absent. `onChange`: for `''` set the model state only and leave the engine state alone; for any other value keep today's two calls (`:291-292`). Dirty check (`:222`): `(defaultAnalysisModel || null) !== account.defaultAnalysisModel`. Save (`:253`): `defaultAnalysisModel: defaultAnalysisModel || null`. The "both phases run on" label (`:358`) uses `defaultAnalysisModel || effectiveAnalysisModel(account)` in both places.
  - `src/components/setup/step-defaults.tsx`: local state `account.defaultAnalysisModel ?? ''` (`:38`, `:56`); the same first option in its `<select>` (`:170-185`); `handleAnalysisModelChange` (`:96-107`) sends `{ defaultAnalysisModel: null }` for `''` and today's payload otherwise.
  - Mock, `src/lib/api.ts:7605-7611`: `MOCK_USER_SETTINGS` gains `automaticAnalysisModel: FALLBACK_ANALYSIS_MODEL`. Confirm the mock PUT (`:8222-8262`) stores a `null` `defaultAnalysisModel` (it filters `undefined` only) and add nothing if it does.
  - Remove the unused reducer `setDefaultAnalysisModel` (`src/store/account-slice.ts:186-188`) and any test of it. Declare it in the PR body under "Also fixed, found in passing".
- **Tests:**
  - `src/lib/models.test.ts` (create if absent): `effectiveAnalysisModel` returns the chosen model, else the automatic model, else `DEFAULT_MODEL`; an empty string counts as absent.
  - `src/store/ui-slice.test.ts`: `fetchAccountSettings.fulfilled` with `defaultAnalysisModel: null, automaticAnalysisModel: 'some:tag'` sets `selectedModel` to `some:tag`; with a chosen model it sets that; with `selectedModelExplicit` true it changes nothing.
  - `src/components/model-settings-form.test.tsx`: with `defaultAnalysisModel: null, automaticAnalysisModel: 'some:tag'` the select's value is `''` and its first option's text starts with `Automatic (`; changing another field and saving sends `defaultAnalysisModel: null`; picking a model and saving sends that string and its engine; picking Automatic over a stored model makes the form dirty and saving sends `null` and does not send a changed `analysisEngine`; with `null` and no other change the form is not dirty.
  - `src/components/setup/step-defaults.test.tsx` (the step's existing test file; find it with `git grep -l "step-defaults" -- "src/**/*.test.tsx"`): with `null` the select shows the Automatic option; picking it dispatches a save with `defaultAnalysisModel: null`.
  - Playwright, one new case in `e2e/model-manager-dual-model.spec.ts` (it already opens `/#/models`, changes a field in this form and saves): the `account-default-analysis-model` select's value is `''` and its selected option text starts with `Automatic (`; select a listed model, Save, the value is that model; select the Automatic option, Save, the value is `''`. Mock mode keeps settings in memory, so the case does not reload.
- **Mutations, each alone:** seed `selectedModel` from `payload.defaultAnalysisModel` only (the `some:tag` seed test goes red); send the raw state string in the save payload (the "sends `null`" test goes red); compare the raw state in the dirty check (the not-dirty test goes red); set the engine when Automatic is picked (the "does not send a changed `analysisEngine`" test goes red).
- **Acceptance:**
  - `npm run openapi:types` leaves `git status` clean.
  - `npm run typecheck` passes. `git grep -n "account\.defaultAnalysisModel\|account?\.defaultAnalysisModel" -- src ":!*.test.ts" ":!*.test.tsx"` lists only `model-settings-form.tsx` and `step-defaults.tsx`.
  - `npm test` passes in full (many test files build account state from `FRONTEND_ACCOUNT_DEFAULTS`).
  - `npx playwright test e2e/model-manager-dual-model.spec.ts e2e/analyzer-endpoints.spec.ts --project=chromium` passes.
  - `git grep -n "setDefaultAnalysisModel" -- src` finds only the form's local state setter.
  - Each mutation's failing output is pasted.
- **Key files:** `openapi.yaml`, `src/lib/api-types.ts`, `src/lib/account-defaults.ts`, `src/lib/models.ts`, `src/store/ui-slice.ts`, `src/store/account-slice.ts`, `src/components/model-settings-form.tsx`, `src/components/setup/step-defaults.tsx`, `src/components/settings/analyzer-request-controls.tsx`, `src/components/analyzer-model-override-badge.tsx`, `src/components/analysing/phase-model-chip.tsx`, `src/views/analysing.tsx`, `src/views/manuscript.tsx`, `src/lib/api.ts`, `e2e/model-manager-dual-model.spec.ts`, and the paired test files.
- **Responsive / touch:** one extra `<option>` in two existing selects; no layout, target-size or hover change. If `npm run test:e2e:visual` shows a diff on a view that renders either select, report it; do not regenerate a baseline without saying so in the PR body.
- **NOT in scope:** any server file; the badge's wording; a note beside the Advanced Settings Ollama model row; `src/components/settings/analyzer-endpoints-section.tsx` (it only writes a choice).

### Task 3. The server reports the automatic model

*Benefit (user):* the picker can say which model Automatic means, and the frontend can seed a run from it.

- **Background.** The frontend (Task 2) reads an optional `automaticAnalysisModel` from the settings response and falls back to the literal `qwen3.5:4b` while the server does not send it. `getResolvedOllamaModel` (`server/src/config/ollama-resolved.ts:42-55`) holds the env → override → default chain inline after its "saved model" check. The response is built by `envDerived` (`server/src/routes/user-settings.ts:94-134`; type at `:65-92`). This task changes no stored value and no precedence.
- **What:**
  - In `config/ollama-resolved.ts`, move lines `:47-54` (the knob lookup, its guard, and the endpoint-id fallback) into `export function getAutomaticOllamaModel(): string`, and have `getResolvedOllamaModel` call it after its saved-model check. Add `export function getAutomaticAnalysisModel(engine: AnalysisEngine): string` returning `configValue<string>('analyzer.gemini.model')` for `'gemini'` and `getAutomaticOllamaModel()` otherwise. Import the `AnalysisEngine` type from `../analyzer/model-id.js` (already imported from for `inferEngineFromModelId`).
  - `envDerived` returns `automaticAnalysisModel: getAutomaticAnalysisModel(settings.analysisEngine)`; add the member to `UserSettingsResponse` with a one-line comment (read-only, never stored).
- **Tests:**
  - `server/src/config/ollama-resolved.test.ts`: `getAutomaticAnalysisModel('local')` follows `OLLAMA_MODEL`, then the override, then the default, and ignores a chosen `defaultAnalysisModel`; `getAutomaticAnalysisModel('gemini')` returns the `analyzer.gemini.model` value; an endpoint id in `OLLAMA_MODEL` gives the registry default.
  - `server/src/routes/user-settings.test.ts`: with `OLLAMA_MODEL=some:tag`, `GET` returns `automaticAnalysisModel: 'some:tag'`; after `PUT { analysisEngine: 'gemini' }` the response's `automaticAnalysisModel` equals the `analyzer.gemini.model` value; `PUT { automaticAnalysisModel: 'x:y' }` answers 200 and the next `GET` does not return `x:y`.
- **Mutation that must turn a test red:** return `settings.defaultAnalysisModel` from `envDerived` for the new field (the `some:tag` test goes red).
- **Acceptance:** `npm --prefix server run test -- src/config/ollama-resolved src/routes/user-settings.test.ts` passes; `npm run typecheck` passes; `npm run check:cycles` passes (the leaf gained no import); the mutation's failing output is pasted.
- **Key files:** `server/src/config/ollama-resolved.ts`, `server/src/config/ollama-resolved.test.ts`, `server/src/routes/user-settings.ts`, `server/src/routes/user-settings.test.ts`.
- **NOT in scope:** the schema, the defaults, any disk write, `openapi.yaml` (done in Task 2).

### Task 4. Nullable storage, the read rule, the marker, and the resolver

*Benefit (user / technical):* both halves of the owner's decision: with nothing chosen `OLLAMA_MODEL` and the override apply, and a chosen model, the factory one included, beats them.

- **Background.** `defaultAnalysisModel` is `z.string().min(1).max(120)` (`server/src/workspace/user-settings.ts:293`) with the factory value `'qwen3.5:4b'` (`:477`). `deriveSettingsFromRaw` (`:1202-1216`) merges the defaults under the file's content and parses. All six settings writers (`writeUserSettings` `:1526-1573`, `writeGeminiApiKey`, `mutateUserSettings`, `writeUpgradeMeta`, `writeSetupCompletedAt`, `writeTourCompletedAt`) pass their merged object through the disk-shape function (see Global constraints for its name) before `writeJsonAtomic`. A build without this change that shares the settings file fails its whole parse on a `null` model and then overwrites the file with defaults, drops any key it does not know, and writes `qwen3.5:4b` back whenever the key is absent; all three were observed on `c895a7a5`. Task 1's tests P1, P2, P3 and P6 are `it.fails` today.
- **What, in `server/src/workspace/user-settings.ts`:**
  - Schema: `defaultAnalysisModel: z.string().min(1).max(120).nullable()`. `DEFAULT_USER_SETTINGS.defaultAnalysisModel = null`; rewrite the comment above it (`:470-476`) to say the shipped model now lives in the `analyzer.ollama.model` registry default.
  - `export const OLDER_BUILD_ANALYSIS_MODEL_FILL = 'qwen3.5:4b';` with a comment: this is what builds before #5127 write when the key is absent; it does not follow the registry default; if the shipped default changes, add the new value beside this one, never replace it.
  - `export function normalizeAnalysisModelChoice(raw: unknown): unknown`: pure, never throws, returns `raw` itself when it is not an object or has nothing to change. It implements the table under "Rule 3" in this plan: delete `defaultAnalysisModel` when it is not a non-empty string; delete it when it equals `OLDER_BUILD_ANALYSIS_MODEL_FILL` and `defaultAnalysisModelChosen` is not `true`. Call it in `deriveSettingsFromRaw` on `loaded`, after `dropInvalidEndpointEntries` and before the default merge. Do NOT feed its output into `migrated`: the read must not rewrite the file.
  - The disk-shape function: when the model is a string, the written object also carries `defaultAnalysisModelChosen: true`; otherwise it carries neither `defaultAnalysisModel` nor `defaultAnalysisModelChosen`. It must not mutate `merged` (the cache keeps that object); when it is still `withUnarchivedEntries`, its early `return merged` (`:1047`) becomes a copy with this step applied.
  - `getCachedDefaultAnalysisModelIfSet` (`:1452-1460`): return type `string | null | undefined`; rewrite its comment (it no longer guards against a default with a colon).
- **What, elsewhere:**
  - `server/src/config/ollama-resolved.ts`: the saved-model check already skips a falsy value; rewrite the doc comment at `:28-41` to the four-step order in this plan's "The new contract", point 3.
  - `server/src/analyzer/index.ts:120`: `opts.model ?? settings.defaultAnalysisModel ?? getAutomaticAnalysisModel('openai')`. `:137`: parse only when the saved model is a string.
  - `server/src/analyzer/preflight.ts:29`: `settings.defaultAnalysisModel ?? getAutomaticAnalysisModel('openai')`.
  - `server/src/routes/setup-readiness.ts:47`: `null` gives `false`.
  - `server/src/workspace/analyzer-endpoints.ts:68`: `defaultAnalysisModel: string | null`; make its reader skip `null`.
  - `server/src/config/ollama-resolved.precedence.test.ts`: change every `it.fails` to `it`.
- **Tests,** new unless stated, in `server/src/workspace/user-settings.test.ts`:
  - **S1, six writers, nothing chosen.** Table over the six writers: start with no file, call the writer, assert the raw file has no own `defaultAnalysisModel` key and no `defaultAnalysisModelChosen` key; reset the cache, read, assert `defaultAnalysisModel === null`.
  - **S2, six writers, a model chosen.** `writeUserSettings({ defaultAnalysisModel: 'gemma3:12b' })`, then each of the other five writers: the raw file still holds `gemma3:12b` and `defaultAnalysisModelChosen: true`.
  - **S3, the read table.** One case per row of "Rule 3": write the bytes, read, assert the in-memory value, and assert the file's bytes are unchanged by the read.
  - **S4, the older-build file.** Write `{ "defaultAnalysisModel": "qwen3.5:4b", "schemaVersion": 2, "displayName": "Scratch" }`. Read. `defaultAnalysisModel === null`, `displayName === 'Scratch'`, and with `OLLAMA_MODEL=some:tag`, `getResolvedOllamaModel() === 'some:tag'`.
  - **S5, clearing.** After a chosen model, `writeUserSettings({ defaultAnalysisModel: null })`: the returned value is `null` and the raw file has neither key.
  - **S6, the marker stays off the wire and out of memory.** After choosing a model, `getCachedUserSettings()` has no `defaultAnalysisModelChosen` key.
  - `server/src/routes/user-settings.test.ts`: a fresh `GET` returns `defaultAnalysisModel: null`; `PUT { defaultAnalysisModel: null }` → 200; `PUT { defaultAnalysisModel: '' }` → 400 and the file unchanged; `PUT { defaultAnalysisModel: 'qwen3.5:4b' }` → the response and the next `GET` hold `qwen3.5:4b`; no response has a `defaultAnalysisModelChosen` key.
  - `server/src/analyzer/index.test.ts` (or the file that already tests `selectAnalyzer`'s endpoint refusals; find it with `git grep -l "not-an-endpoint" -- "server/src/**/*.test.ts"`): engine `openai` with `defaultAnalysisModel: null` throws `AnalyzerEndpointMissingError` with reason `not-an-endpoint` and a non-empty model name; engine `local` with `null` and `OLLAMA_MODEL=some:tag` selects `some:tag`.
  - Existing tests that expect the string default from a fresh read or `DEFAULT_USER_SETTINGS` are updated to `null`; a test that seeds `defaultAnalysisModel: ''` to dodge the old shadowing may keep doing so.
- **Mutations, each alone, with the test that must go red:**
  - restore the string default at `DEFAULT_USER_SETTINGS` → P1;
  - remove the `normalizeAnalysisModelChoice` call → P6 and S4;
  - drop the marker condition from the rule (treat every `qwen3.5:4b` as not chosen) → P7;
  - stop the disk-shape function writing the marker → P7;
  - stop the disk-shape function deleting a `null` model → S1;
  - feed the normalised object into `migrated` → S3 ("bytes unchanged by the read").
- **Acceptance:**
  - `npm --prefix server run test -- src/config/ollama-resolved src/workspace/user-settings src/routes/user-settings.test.ts` passes.
  - `git grep -n "it.fails" -- server/src/config/ollama-resolved.precedence.test.ts` returns nothing.
  - `npm run test:server` passes once at this commit (31 test files across the server and the frontend mention the field, and many more seed the settings cache from the defaults).
  - `npm run typecheck` and `npm run check:cycles` pass.
  - Each of the six mutations' failing output is pasted.
- **Key files:** `server/src/workspace/user-settings.ts`, `server/src/workspace/user-settings.test.ts`, `server/src/config/ollama-resolved.ts`, `server/src/config/ollama-resolved.precedence.test.ts`, `server/src/analyzer/index.ts`, `server/src/analyzer/preflight.ts`, `server/src/routes/setup-readiness.ts`, `server/src/workspace/analyzer-endpoints.ts`, `server/src/routes/user-settings.test.ts`.
- **NOT in scope:** `schemaVersion`; a file rewrite on read; `sidecarUrl`; `defaultTtsModelKeyExplicit`; which Gemini model a run with no request model uses ("Findings made in passing", 2); any frontend file.

### Task 5. Wording: the registry description, `.env.example`, the wiki, release notes

*Benefit (user / technical):* the documented precedence matches the code (the issue's acceptance).

- **Background.** The knob's help text (`server/src/config/registry.ts:1113`) says `OLLAMA_MODEL` is "the last-resort fallback" and that "The Model Manager model picker takes precedence". The same sentence is generated into `server/.env.example:581` by `npm run config:sync`. The hand-written block at `server/.env.example:21-28` says `OLLAMA_MODEL` "is only consulted as a last-resort fallback (no UI pick, no Ollama-shape default)". After Task 4 the order is: a model chosen in the picker, then `OLLAMA_MODEL`, then the Advanced Settings override, then the shipped default.
- **What:**
  - `registry.ts:1113` help: `Ollama model tag used for local analysis when no analysis model is chosen in Model Manager (the picker reads "Automatic"). OLLAMA_MODEL beats this setting; a model chosen in the picker beats both.` Rewrite the trailing comment at `:1115`: it cites "`.env.example` (line 23)" and `DEFAULT_USER_SETTINGS.defaultAnalysisModel`, both now wrong; say this default is the shipped analysis model.
  - Run `npm run config:sync`; commit the regenerated `server/.env.example`.
  - `server/.env.example:21-26`, hand-written: "Which Ollama model runs: a model chosen under Admin → Model Manager → Defaults for new books → Analysis model wins. While that picker reads "Automatic", OLLAMA_MODEL below is used, then the Advanced Settings "Ollama model" value, then the shipped default."
  - `src/components/model-settings-form.tsx:493`, the Ollama URL row's sublabel: replace "The Ollama model tag is whatever you pick above under "Analysis model"" with "The Ollama model is the one picked above under "Analysis model", or the server's default while that reads Automatic".
  - `docs/wiki/Model-Manager.md:60`: the "Analysis model" row says the default is Automatic and what Automatic resolves to.
  - `docs/release-notes-next.md` and `RELEASE_NOTES.md`: the entries under "Release notes" below.
  - This plan: `status: active` when the chain starts; Ship notes when it ships; the `docs/features/INDEX.md` entry kept in step.
- **Test:** `server/src/config/env-example.test.ts` and `npm run config:check` already fail when the generated block and the registry disagree. Add one assertion to `server/src/config/registry.test.ts` (or the file that already asserts knob help text; find it with `git grep -l "analyzer.ollama.model" -- "server/src/config/*.test.ts"`): the help for `analyzer.ollama.model` does not contain `last-resort`.
- **Mutation that must turn it red:** put the old help sentence back.
- **Acceptance:** `npm run config:check` passes; `git grep -n "last-resort fallback" -- server/.env.example server/src/config/registry.ts` returns only the unrelated line about `gemma-4-31b-it` (`registry.ts:1127`); both release-notes files hold the new entries; `npm run verify:fast:branch` passes on the finished branch; the mutation's failing output is pasted.
- **Key files:** `server/src/config/registry.ts`, `server/.env.example`, `src/components/model-settings-form.tsx`, `docs/wiki/Model-Manager.md`, `docs/release-notes-next.md`, `RELEASE_NOTES.md`, `docs/features/INDEX.md`, this plan.
- **NOT in scope:** `docs/testing/onbox-acceptance-register.md` and its live view (no row is owed); CLAUDE.md.

## Test plan

### Automated coverage

- Vitest server `server/src/config/ollama-resolved.precedence.test.ts`: P1-P7, one per tier, plus the real-read and deliberate-factory cases.
- Vitest server `server/src/config/ollama-resolved.test.ts`: `getAutomaticAnalysisModel`.
- Vitest server `server/src/workspace/user-settings.test.ts`: S1-S6 (disk shape for all six writers, the read table, the older-build file, clearing, the marker).
- Vitest server `server/src/routes/user-settings.test.ts`: `null` round-trip, 400 on an empty string, `automaticAnalysisModel`, no marker in a response.
- Vitest frontend: `effectiveAnalysisModel`, the `ui.selectedModel` seed, both pickers.
- Playwright: one case in `e2e/model-manager-dual-model.spec.ts`.
- Not covered by an automated test: a real older build reading and rewriting the file. S4 pins what this build does with the file an older build leaves; the older build's side was observed once on `c895a7a5` (see "The bug, observed") and is checked again by hand in step 6.

### Manual acceptance walkthrough

Run in the PR; results go in the PR body. Every server here runs with `USER_SETTINGS_FILE` pointing at one scratch file, and the real file's sha256 is taken before step 1 and after step 6. No Ollama, GPU or sidecar is needed: the checks read responses and log lines.

New build: `npm run dev` in the implementation worktree, with `OLLAMA_MODEL=some:tag` in its `server/.env`.

1. Start with the scratch file holding `{"defaultAnalysisModel":"qwen3.5:4b","displayName":"Scratch"}`. `GET /api/user/settings` returns `defaultAnalysisModel: null` and `automaticAnalysisModel: "some:tag"`. The scratch file is unchanged.
2. Open Model Manager. The Analysis model picker reads `Automatic (some:tag)`.
3. Start an analysis of any small book. The server log line written by `server/src/routes/analysis.ts:5330` shows `model="some:tag"`. (The run may then fail because the model is not installed; the log line is the check.)
4. In the picker choose "Qwen3.5 4B", Save. The file holds `"defaultAnalysisModel": "qwen3.5:4b"` and `"defaultAnalysisModelChosen": true`. Restart the server: the picker still shows Qwen3.5 4B, and a new analysis logs `model="qwen3.5:4b"`.
5. Choose the Automatic option, Save. The file has neither key; the picker reads `Automatic (some:tag)`.
6. Older build. Choose "Qwen3.5 4B" again and Save, then stop the new server. Create a detached worktree at `c895a7a5` (`git worktree add --detach ../wt-5127-older c895a7a5`), never the primary checkout. Junction `node_modules` and `server/node_modules` into it, give it its own `PORT`, `LOCAL_TTS_PORT` and a scratch `WORKSPACE_DIR` in `server/.env`, set `DISABLE_AUTOSTART_SIDECAR=1`, and the same `USER_SETTINGS_FILE`. Start its server.
   - `GET /api/user/settings` on the older build returns `displayName: "Scratch"` (proof it parsed the file rather than falling back to defaults).
   - `PUT /api/user/settings` on the older build with `{"displayName":"Scratch 2"}`. The file now holds `"defaultAnalysisModel": "qwen3.5:4b"` and no `defaultAnalysisModelChosen`.
   - Stop it, start the new build. The picker reads `Automatic (some:tag)` and `displayName` is `Scratch 2`. This is the documented loss of a deliberate factory pick.
   - Remove the detached worktree.

### On-box acceptance

None owed, and no task adds a register row. Every behaviour here is a function of a settings file, two env-or-override values and a request body: no GPU, no live sidecar, no analyzer, no book content. Step 3 reads a log line and does not need the model to exist. Step 6 needs a second checkout, not hardware.

## Release notes

`docs/release-notes-next.md` (technical):

> - **`OLLAMA_MODEL` and the Advanced Settings Ollama model now apply when no analysis model is chosen** (#5127, PR #NNNN). `defaultAnalysisModel` is nullable: `GET /api/user/settings` returns `null` until a model is picked, plus a read-only `automaticAnalysisModel` (what `null` resolves to for the saved engine). `PUT` accepts `null` to clear the choice; an empty string is a 400. Order for the Ollama tag: a chosen model, then `OLLAMA_MODEL`, then the `analyzer.ollama.model` override, then the shipped default. Before, the factory `qwen3.5:4b` filled the field on every read and shadowed the env var and the override, and the UI sent it as the per-run model. A settings file holding `qwen3.5:4b` from before this change is read as "not chosen"; pick the model again in Model Manager to pin it against `OLLAMA_MODEL`. `null` is never written to the file, so older builds sharing it keep reading it; a chosen model is written with a disk-only `defaultAnalysisModelChosen` key. Known limit: a deliberate pick of `qwen3.5:4b` is forgotten if an older build rewrites the file.

`RELEASE_NOTES.md` (user-facing):

> - **The Analysis model can be left on Automatic.** Automatic uses your server's configured model and tells you which one that is. Pick a model yourself and Castwright uses exactly that one.

## Out of scope

- Which Gemini model a run with no request model uses when a Gemini model is chosen in the picker ("Findings made in passing", 2).
- A sign on the Advanced Settings "Ollama model" row that a chosen model is overriding it.
- Blocking a save of engine `openai` with no endpoint model chosen. The run already refuses it with `not-an-endpoint`.
- Removing a stale `qwen3.5:4b` from the file on read.
- `schemaVersion`, `sidecarUrl`, and anything else in plan 299.
- Retrofitting `defaultTtsModelKeyExplicit` to this pattern.
- Treating `gemini-3.1-flash-lite` (the pre-`v1.14.0` factory value) as not chosen.
- The override badge's wording.

## Open questions

1. **Is a disk-only marker acceptable here?** Options: (a) the marker, as designed (recommended); (b) no marker, and the factory model in the file always means "not chosen", so a user cannot pin `qwen3.5:4b` against `OLLAMA_MODEL` from the picker; (c) no marker and a `schemaVersion` rule ("in a stamped file every model is a choice"), which makes every older-build rewrite a pick and brings the bug back for anyone with an older worktree.
2. **Should this chain wait for the #2639 PR to merge?** Recommended yes (same files, no shared mechanism). The alternative is to run both and rebase whichever merges second.
3. **Should a chosen Gemini model also beat `GEMINI_MODEL` on runs that send no model?** See finding 2. Not decided by the owner's two rules, which speak of `OLLAMA_MODEL`. Recommendation: its own issue.

## Findings made in passing

Reported, not fixed here unless a task says so.

1. **The UI sends the factory model as a per-run pick on every ordinary analysis** (`src/store/ui-slice.ts:597-607`, `src/views/analysing.tsx:458`, `:644`). The issue describes the resolver only; this second layer would have kept `OLLAMA_MODEL` inert for book analysis after a resolver-only fix. Fixed by Task 2.
2. **Engine `gemini`: `selectAnalyzer({})` ignores the model chosen in the picker** and uses the `analyzer.gemini.model` knob (`server/src/analyzer/index.ts:157`; `preflight.ts:30`). UI runs are unaffected because they send the picker's model in the request; a run that sends no model (a per-phase split with one phase blank, script review with an empty model) uses `GEMINI_MODEL`. Same class as this issue, for Gemini. Needs an owner decision (open question 3); not filed.
3. `setDefaultAnalysisModel` (`src/store/account-slice.ts:186-188`) has no caller. Removed in Task 2.
4. `server/src/config/registry.ts:1115` cites "`server/.env.example` (line 23)" for the `OLLAMA_MODEL` line; it is at `:28` (hand-written) and `:582` (generated). Rewritten in Task 5.
5. The OpenAPI description of `defaultAnalysisModel` (`openapi.yaml:6398-6402`) calls it "seed-only" and cites `MODEL_OPTIONS`; the server has read it for routing since #3084. Rewritten in Task 2.

## Not verified

1. That every release from `v1.14.0` on drops unknown keys and writes the factory model back. Observed on `c895a7a5` only; the per-tag check covered the factory value and the presence of `schemaVersion` in the schema, not the writers.
2. Which frontend unit tests change when `FRONTEND_ACCOUNT_DEFAULTS.defaultAnalysisModel` becomes `null`. Task 2's acceptance is the full `npm test`, not a list.
3. Whether a visual baseline covers the Model Manager or the first-run Defaults step. `e2e/responsive/visual.spec.ts` was grepped for `models`, `setup` and `account` and showed no match; the spec was not read in full.
4. That `e2e/model-manager-dual-model.spec.ts` can drive the analysis-model select without further mock setup. `e2e/analyzer-endpoints.spec.ts:51-52` drives the same select on the same page.
5. The names of the test files Tasks 2, 4 and 5 point at by `git grep` (the step-defaults test, the `selectAnalyzer` refusal test, the registry help test).
6. That `analyzer-endpoints.test.ts`'s classification of model-id fields (`MODEL_ID_SETTING_FIELDS`, `server/src/workspace/analyzer-endpoints.ts:73-78`) still recognises the field once its zod type is nullable. Task 4's full server run will show it.
7. The `expectedModel` field name in the Ollama health response; the walkthrough uses the analysis log line instead.
8. Whether any open PR other than plan 299's chain edits the same lines of `model-settings-form.tsx` or `user-settings.ts`.
9. That `DISABLE_AUTOSTART_SIDECAR=1` alone keeps the older build in step 6 from touching a sidecar (taken from plan 299's walkthrough, which lists the same doubt).
10. Whether plan number 301 is claimed by an unpushed branch. No `301-*.md` exists on any remote branch as of 2026-12-04.

## Ship notes

(Filled in when status flips to `stable`.)
