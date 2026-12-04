---
status: active
shipped: null
owner: null
---

# Surfacing a Whisper model that cannot load (`qa.asr.model`)

> Status: active (design settled by the owner on 2026-12-04; no code yet)
> Key files: `server/tts-sidecar/main.py`, `server/src/routes/sidecar-health.ts`, `src/lib/api.ts`, `src/lib/use-tts-lifecycle.ts`, `src/components/AsrStatusBadge.tsx`, `src/components/tts-notice-banner.tsx`, `src/components/layout.tsx`, `src/components/settings/override-row.tsx`, `src/views/advanced.tsx`
> URL surface: none new (a notice row under the top bar on every stage, and a warning line on one row of `#/advanced`)
> OpenAPI ops: none. `GET /api/sidecar/health` is not an `openapi.yaml` path (it is only named in four descriptions, `openapi.yaml:4374`, `:4437`, `:6547`, `:9962`); its type is hand-written at `src/lib/api.ts:7330`.
> Issue: [#2131](https://github.com/dudarenok-maker/Castwright/issues/2131). Refs #2011, #2008.

This is the design pass the issue's second comment asks for. The issue's first comment (2026-08-06) decided **what**: keep #2011's non-fatal skip, show one operator-visible error per model name, no startup probe. This plan decides **where** it surfaces and gives the task breakdown. The owner's four choices on the draft (issue comment "Owner choices on the draft plan (2026-12-04)") are applied below as settled.

## Benefit / Rationale

- **User:** a mistyped Whisper model name stops being silent. One line under the top bar names the bad value and the setting to fix, and the setting's own row in Advanced Configuration carries a warning while its value is the one that failed. Today there is no feedback at save, at sidecar start or at render.
- **Technical:** the sidecar records the one fact only it can know (the model failed to *load*, as opposed to one transcribe failing) and reports it on the health poll the app already makes. No new endpoint, no new poll, no new event channel.
- **Architectural:** it extends an existing pattern (a sticky, real-attempt fact on `/health`, as `whisper_import_ok` already is, `server/tts-sidecar/main.py:12181`) and an existing surface (a server-reported condition row in `TtsNoticeBanner`, as `coquiExtras` already is, `src/components/tts-notice-banner.tsx:49-52`).

## The problem, with evidence

1. `qa.asr.model` is a free-text string knob with no `pattern` (`server/src/config/registry.ts:503-512`). Saving any value succeeds. It is `apply: 'restart-sidecar'`, and the restart is a manual button (`src/store/config-slice.ts:249-254`, `src/components/settings/restart-sidecar-banner.tsx:24-31`).
2. The sidecar reads it once, at engine construction: `self._model_name = (os.environ.get("ASR_MODEL", "base").strip() or "base")` (`server/tts-sidecar/main.py:9627`). Nothing validates it at start. Node passes the resolved knob as `ASR_MODEL` on every spawn, and leaves it unset when the knob is at its default so the sidecar's own `"base"` applies (`server/src/tts/spawn-sidecar.ts:596-599`).
3. The value is first used when `_ensure_loaded` constructs `WhisperModel(self._model_name, ...)` (`main.py:9718-9722`), on the first `/transcribe`. `transcribe()` calls `_ensure_loaded` twice before it touches the model (`main.py:9774`, `:9788`), so a load failure always raises before inference (`main.py:9803`).
4. The route catches every exception, logs it, and answers a fixed body: `{"detail": "Internal error."}` with status 500 (`main.py:13685-13694`). The exception text never leaves the sidecar log, on purpose.
5. Node therefore sees only `TTS sidecar /transcribe returned 500: {"detail":"Internal error."}`, marked `transient: true` (`server/src/tts/transcribe-client.ts:131-137`). **Node cannot tell "the model cannot load" from "this one transcribe failed".** Both are the same 500.
6. Since #2011 the chapter's ASR pass catches that error, writes a `console.warn`, and carries on; after three failures in a row it gives up for the chapter (`server/src/tts/synthesise-chapter.ts:3229-3258`). The chapter completes. Nothing reaches the browser.
7. `/health` reports only `asr_loaded` and `asr_device` for ASR (`main.py:12185-12186`), forwarded as `asrLoaded` / `asrDevice` (`server/src/routes/sidecar-health.ts:536-538`). With a bad name the top-bar pill reads "Whisper ASR idle" for ever (`src/lib/use-tts-lifecycle.ts:336-341`, `src/components/AsrStatusBadge.tsx:28-34`), which looks normal.
8. Node has a filesystem probe for the configured model's weights (`whisperModelPresent`, `server/src/tts/whisper-install-detect.ts:49`). It cannot stand in for this design: a missing snapshot is also the normal state of a valid model that has not been downloaded yet, which is the reason the issue rules out a probe.

Point 5 fixes where the state must be recorded: **in the sidecar, at the load**. Any latch placed in Node (the issue's entry points `transcribe-client.ts`, `segment-asr-qa.ts`, `synthesise-chapter.ts`) would have to guess from an opaque 500, and constraint 4 of the issue forbids guessing silently.

## Decisions (owner, 2026-12-04)

1. **Reset rule: sidecar-only state.** The row shows what the running sidecar last failed on. Node holds nothing. After saving a fix but before restarting, the banner still names the old value, because that is still what the sidecar is using. The state is empty after any sidecar restart until the next failed load.
2. **Dismissal: dismissible for this page load.** The banner row has a close button. A reload shows it again while the sidecar still reports the failure. Nothing is persisted.
3. **Settings row: yes.** The "Content-QA (Whisper) model" row in Advanced Configuration also shows a small inline warning when its effective value is the name that failed. This is Task 5; the draft had the banner only.
4. **When ASR QA is off: always shown.** The banner row and the settings-row warning show whenever the sidecar reports the failure, whatever `qa.asr.enabled` is. Caption export and clone ingest also call `/transcribe` (`server/src/export/caption-cues.ts:166`, `server/src/tts/clone-ingest.ts:62`).

Nothing is left open with the owner. The two facts only a real `faster-whisper` can settle are on-box items (see "Unverified assumptions" 1 and 2), not decisions.

## Channels considered

**A. Sidecar health field, shown as a banner row (chosen).** The only layer that can tell a load failure from a transcribe failure records it. The state is true for as long as the problem is, clears itself when a load succeeds, survives a page reload, and shows in every tab and on every device. It reuses the 30 s poll (`src/lib/use-tts-lifecycle.ts:291`). There is no emitter that could fire per sentence. Cost: up to 30 s before the row appears.

**B. A toast through `src/store/notifications-slice.ts` (rejected).** Toasts live in one tab's memory and are gone on reload while the misconfiguration stays. It needs a new server-to-client event, a Node-side latch, and a way to tell the failure classes apart that Node does not have (point 5).

**C. A generation SSE event plus a line on the Generate view (rejected).** Only visible on one book's Generate view while the stream is live. Captions and clone ingest would not be covered. Same Node-cannot-classify problem as B.

## Design: exact contract

An unloadable `qa.asr.model` is **engine state**, not an event. It is recorded where it is known, reported on the existing poll, and shown for as long as it is true.

### Sidecar (`server/tts-sidecar/main.py`)

- New attribute on `WhisperEngine`, set in `__init__` (`:9611-9643`): `self._load_failed_model: Optional[str] = None`.
- In `_ensure_loaded`, the `WhisperModel(...)` construction (`:9718-9722`) is wrapped: on any `Exception` set `self._load_failed_model = self._model_name` and re-raise the same exception unchanged. On success, set `self._load_failed_model = None` next to the existing `self._device = dev` (`:9724`).
- Only the model construction is wrapped. **Not** the `faster_whisper` import (`:9685-9703`; a broken package is already reported by `whisper_import_ok`), and **not** `model.transcribe` (`:9803`). This is how the design meets constraint 4: a failure during inference never sets the field.
- `_drop_model_locked` (`:9836-9854`), `unload` and idle-evict do not touch the field.
- `/health` gains one key beside `asr_loaded` (`:12185`): `"asr_load_failed_model": ASR._load_failed_model` (a string, or `null`). The value is the operator's own configured name, already stripped. **No exception text is added to `/health`**, matching the rule at `main.py:12201-12204`. The `/transcribe` 500 body is unchanged.

| Event | `_load_failed_model` |
|---|---|
| Process start | `None` |
| `WhisperModel(...)` raises | the model name |
| `WhisperModel(...)` raises again (every later segment) | unchanged, same name |
| `WhisperModel(...)` succeeds later (e.g. the network came back) | `None` |
| `faster_whisper` import fails | unchanged |
| GPU admission answers `noCapacity` before the load (`main.py:13672-13673`) | unchanged |
| `model.transcribe` raises | unchanged |
| unload / idle-evict | unchanged |
| sidecar restart (which is how a changed `qa.asr.model` takes effect) | `None` |

### Server (`server/src/routes/sidecar-health.ts`)

- `SidecarHealthBody` gains `asr_load_failed_model?: string | null` beside `asr_device` (`:160`).
- `SidecarHealthResult` gains `asrLoadFailedModel?: string | null` beside `asrDevice` (`:423`).
- `probeSidecarHealth` forwards it beside `asrDevice` (`:538`): a non-empty string passes through, anything else (absent on an older sidecar, wrong type, empty) becomes `null`.
- Nothing else in Node changes. `synthesise-chapter.ts`, `transcribe-client.ts` and `segment-asr-qa.ts` are **not touched**.

### Frontend: health type, hook, status pill

- `SidecarHealth` (`src/lib/api.ts`, beside `asrDevice` at `:7394`) gains `asrLoadFailedModel?: string | null`. The mock health (`api.ts:9303`) is left alone; absent means `null`.
- `AsrLifecycle` (`src/lib/use-tts-lifecycle.ts:86-92`) gains `loadFailedModel?: string | null`. The hook sets it in the `asr` object (`:459-463`): `loadFailedModel: sidecarHealth?.asrLoadFailedModel ?? null`. No new state, no new poll. The field is optional so the inert stub (`src/views/generation.tsx:120`) and existing test literals need no edit.
- `AsrStatusBadge` gains a `loadFailed?: boolean` prop. When true and the state would otherwise be idle, the pill reads "Whisper ASR failed to load" in the rose tone instead of "Whisper ASR idle" (`src/components/AsrStatusBadge.tsx:25-34`). `ready` and `unreachable` are unchanged. `layout.tsx:2080` passes `loadFailed={ttsLifecycle.asr.loadFailedModel != null}`. The pill is still only mounted when ASR QA is enabled (`layout.tsx:2079`); the banner row is what covers the ASR-off case.

### Frontend: banner row

- `TtsNoticeBanner` gains a prop `asrLoadFailedModel?: string | null` and one amber `role="alert"` row, styled like the `tripNotice` row (`src/components/tts-notice-banner.tsx:172-187`). The copy lives in this component as one exported function, `asrLoadFailureText(model)`.
- **Dismissal (decision 2):** a close button stores the dismissed model name in component state, the same shape as `dismissedExtras` (`tts-notice-banner.tsx:109`, `:119-124`). The row is hidden while the reported name equals the dismissed name. It is not persisted. A different model name shows the row again at once. This is the "once per model name" rule on the client.
- The early return (`tts-notice-banner.tsx:129-131`) gains the new row as one more thing that keeps the banner mounted.
- `layout.tsx:2478`: the mount gate becomes `showTtsControls || ttsLifecycle.sidecarHealth?.coquiExtras || ttsLifecycle.asr.loadFailedModel`, and the new prop is passed. The gate does not read `asr.enabled` (decision 4).

Draft copy (must pass the `castwright-voice` check at implementation; the wording is not part of the contract, the two named facts are):

> Speech checks are off: the Whisper model "basee" could not be loaded. Check "Content-QA (Whisper) model" (`qa.asr.model`) in Advanced Configuration, then restart the voice engine. Chapters still render, without the transcript check.

The row must name (1) the offending value and (2) the setting, by label and key.

### Frontend: inline warning on the settings row (decision 3)

How the row is built today: `AdvancedView` maps every descriptor to a presentational `OverrideRow` (`src/views/advanced.tsx:607-621`). `OverrideRow` takes props only and has no slice access (`src/components/settings/override-row.tsx:1-3`). The view already decorates a row with runtime state it holds itself: `deriveStaleReason` (`advanced.tsx:82-90`) turns GPU residency into `value.staleReason`, which the row renders as a badge (`override-row.tsx:706-713`). The row already has a full-width message line under the control, the save-error region (`override-row.tsx:770-784`).

How the view can read sidecar health: `Layout` owns the only `useTtsLifecycle()` call and hands it to every route through the outlet context (`src/components/layout.tsx:155`, `:178`, `:2507`). The Generate view reads it with `useOutletContext<LayoutContext | null>()` and falls back when mounted outside a Layout (`src/views/generation.tsx:1619-1620`). `AdvancedView` is a route under the same Layout (`src/routes/index.tsx:552-565`, `:1474`). Reading the context there adds no poll, which keeps the one-poll rule (`src/lib/use-tts-lifecycle.ts:12-21`).

The design:

- `AdvancedView` reads `useOutletContext<LayoutContext | null>()` and takes `outletCtx?.ttsLifecycle.asr.loadFailedModel ?? null`. No Layout (the existing tests render the view bare, `src/views/advanced.test.tsx:177-181`) means `null` and no warning.
- A pure exported helper beside `deriveStaleReason`: `asrModelLoadFailed(effective: unknown, failedModel: string | null): boolean`. It is true when `failedModel` is set and equals the row's effective value after the same normalisation the sidecar applies at `main.py:9627`: `String(effective).trim()`, with an empty result read as `"base"`. The comparison is exact (case-sensitive), because the sidecar passes the name through unchanged.
- `OverrideRow` gains one optional prop, `warning?: string | null`. When set it renders one line under the control row and above the save-error region: `<p role="status" id="knob-warning-<key>" data-testid="knob-warning-<key>">` in the amber text tone the locked save error already uses (`override-row.tsx:778`). The control's `aria-describedby` (`override-row.tsx:731`) lists the warning id as well as the error id when both are present. `aria-invalid` stays tied to the save error only: the value saved correctly.
- `AdvancedView` passes `warning` only for the `qa.asr.model` descriptor, and only when `asrModelLoadFailed(value.effective, failedModel)` is true. The text comes from a second exported function next to `asrLoadFailureText`, so both strings live in one file.
- The warning is not dismissible and does not follow the banner's dismissal. It goes away when the field no longer holds the failed name (the operator typed a fix; the banner still shows until the restart) or when the sidecar stops reporting the failure. It shows on an env-locked row too.

Draft copy (same `castwright-voice` gate):

> The voice engine could not load this model. Speech checks are skipped until it loads.

### How this meets the issue's five constraints

1. **Once per model name, not per segment.** The surface is a state row, not an emitted event, so a thousand failing segments keep one field at one value and one row on screen. A dismissed name stays dismissed across polls.
2. **Resets when `qa.asr.model` changes.** Per decision 1: the field names the model the *running* sidecar is using; a changed setting takes effect at the sidecar restart, and the new process starts with the field empty. The settings-row warning clears earlier, as soon as the saved value differs from the failed name.
3. **#2011 unchanged.** No file on the render path is edited.
4. **Unresolvable vs. one failed transcribe.** Decided by *where* the exception is raised (model construction vs. inference), not by parsing its text. It is deliberately conservative inside the load case: a typo, a valid model that cannot be downloaded because the box is offline, and an out-of-memory load all set the field. All three recur for every segment until fixed, and the field clears itself as soon as a load succeeds. The copy says "could not be loaded", not "is misspelt".
5. **Names the value and the setting.** In the banner copy.

### Accepted costs

- **Up to 30 s delay** before the row appears (the poll interval).
- **Gap after a sidecar restart** (decision 1). A memory recycle restarts the sidecar mid-book. The new process reports no failure until its first failed load, so the row and the settings warning can disappear for the length of one chapter's synthesis and come back.
- **A row can outlive its relevance** if the operator turns ASR QA off without restarting the sidecar (decision 4). It is dismissible, and the next restart clears it.

## Architectural impact

- **New seams:** one sidecar attribute, one `/health` key, one forwarded field, one hook field, one badge prop, one banner prop, one `OverrideRow` prop, one outlet-context read in `AdvancedView`. No env var, no registry knob, no endpoint, no slice.
- **Invariants preserved:** #2011's non-fatal contract; the one-poll rule; no raw exception text on `/health` or in a `/transcribe` body; `OverrideRow` stays props-only. The cast/book lock rules are not involved (no workspace write).
- **Migration:** none. An older sidecar omits the key and Node reads `null`.
- **Reversibility:** revert the PR. Nothing persists.

## Invariants to preserve

1. A `verify()` failure in the ASR pass returns `null` and the chapter completes: `server/src/tts/synthesise-chapter.ts:3232-3258`. Pinned by `server/src/tts/synthesise-chapter-asr.test.ts:314` (#2011) and `:452` (F3). Both must stay green **unmodified**.
2. `/transcribe` answers a fixed body on failure: `server/tts-sidecar/main.py:13694`.
3. `/health` carries no exception text: `main.py:12201-12204`.
4. `_ensure_loaded` re-raises non-`ImportError` import failures unchanged: `main.py:9697-9698`.
5. `asrEnabled` comes from Node's config, not the sidecar body: `server/src/routes/sidecar-health.ts:536`.
6. The banner renders nothing when it has nothing to show: `src/components/tts-notice-banner.tsx:129-131`.
7. `OverrideRow` has no slice or context access: `src/components/settings/override-row.tsx:1-3`.

## Task breakdown

Six tasks, in this order. Each task is one commit: one change, its tests, and its mutation check (apply each listed mutation by hand, see the named test go red, revert; name the mutations in the commit message). All six ship in **one PR** (`fix(sidecar,server,frontend): ...`, `Closes #2131`), review depth `high` (multi-scope). Branch: `fix/sidecar-2131-asr-model-load-error`. Every task leaves the tree green on its own.

**Push note.** Only Task 1 touches `server/tts-sidecar/**`. Any push whose commits include Task 1 makes `pre-push` run the scope-gated `test:sidecar` step (about 7 minutes; it prints a SKIP banner and exits 0 in a worktree with no `server/tts-sidecar/.venv`). In a worktree without the venv junction, run Task 1's pytest command by hand in a tree that has it before pushing, and say so in the PR body. Tasks 2 to 6 touch no sidecar file.

### Task 1. Sidecar records the failed load and reports it on `/health`

- **Touches `server/tts-sidecar/**`:** yes.
- **What:** the `_load_failed_model` attribute, the wrap around the model construction, the reset on success, the `/health` key. Exactly as "Sidecar" above.
- **Files:** `server/tts-sidecar/main.py` (`WhisperEngine.__init__` `:9611-9643`; `_ensure_loaded` `:9718-9724`; the `/health` dict `:12185-12186`). `server/tts-sidecar/tests/test_transcribe.py` (new tests beside `test_health_reports_asr_state` at `:658`, using the fixtures `fake_whisper_module` `:100` and `asr_client` `:579`; the missing-package pattern is at `:313`).

| Test | Asserts | Mutation that must turn it red |
|---|---|---|
| `test_load_failure_records_the_model_name_and_still_raises` | a fake `WhisperModel` whose constructor raises, `ASR_MODEL=basee`: `transcribe()` raises the same exception object; `_load_failed_model == "basee"` | delete the assignment in the `except` |
| `test_health_reports_asr_load_failed_model` | `/health` is `null` before; after a failing `POST /transcribe` (still 500, body still `{"detail": "Internal error."}`) it is `"basee"`; five more failing calls leave it `"basee"` | drop the key from the `/health` dict |
| `test_successful_load_clears_the_load_failure` | constructor fails once then succeeds: field goes `"basee"` then `None` | delete the reset on success |
| `test_inference_failure_does_not_record_a_load_failure` | constructor succeeds, `model.transcribe` raises: field stays `None` | widen the `try` to cover the whole of `transcribe()` |
| `test_missing_faster_whisper_does_not_record_a_load_failure` | import fails: field stays `None`, `whisper_import_ok` is `False` | move the `try` up to cover the import |
| `test_unload_keeps_the_load_failure` | set the field, call `unload()`: unchanged | reset the field in `_drop_model_locked` |
| `test_health_load_failure_carries_no_exception_text` | the exception message contains a marker string; the `/health` body does not | report `str(e)` instead of the name |

- **Acceptance:** (a) the seven tests pass: from `server/tts-sidecar`, `.venv\Scripts\python.exe -m pytest tests/test_transcribe.py -m "not golden" -q`; (b) every existing test in that file passes unmodified; (c) `npm run test:sidecar` is green; (d) each mutation was applied and reverted.
- **Not in scope:** any change to the `/transcribe` route or its bodies; classifying the failure; a load timeout; the speaker-embedding engine.

### Task 2. Node forwards the field

- **Touches `server/tts-sidecar/**`:** no.
- **What:** the two type fields and the normalising forward. As "Server" above.
- **Files:** `server/src/routes/sidecar-health.ts` (`:160`, `:423`, `:538`). `server/src/routes/sidecar-health.test.ts` (beside the ASR case at `:170`).

| Test | Asserts | Mutation |
|---|---|---|
| forwards `asr_load_failed_model` as `asrLoadFailedModel` | body `"basee"` gives `asrLoadFailedModel: 'basee'` | hard-code `null` in the forward |
| normalises absent / non-string / empty to `null` | three bodies (key absent, `42`, `""`), all `null` | replace the type check with `body.asr_load_failed_model ?? null` (the number case goes red) |

- **Acceptance:** (a) `npm --prefix server run test -- src/routes/sidecar-health.test.ts` is green; (b) `git diff --stat main -- server/src/tts/` is empty; (c) `npm run typecheck` is clean.
- **Not in scope:** a Node-side hold or latch (decision 1); any render-path file; `openapi.yaml` (the route is not in it).

### Task 3. Health type, hook field and status pill

- **Touches `server/tts-sidecar/**`:** no.
- **What:** `asrLoadFailedModel` on the client health type, `asr.loadFailedModel` on the hook, the pill's "failed to load" state and its wiring in Layout. As "Frontend: health type, hook, status pill" above.
- **Files:** `src/lib/api.ts` (`:7394`, type only). `src/lib/use-tts-lifecycle.ts` (`:86-92`, `:459-463`). `src/components/AsrStatusBadge.tsx` (`:9-34`). `src/components/layout.tsx` (`:2080`). Tests: `src/lib/use-tts-lifecycle.test.ts` (beside `:116-131`), `src/components/AsrStatusBadge.test.tsx` (beside `:20`), `src/components/layout.test.tsx` (a source pin in the style of `:7187-7200`).

| Test | Asserts | Mutation |
|---|---|---|
| hook exposes `asr.loadFailedModel` from health | `'basee'` in, `'basee'` out; absent gives `null` | return `null` unconditionally |
| pill reads "Whisper ASR failed to load" (rose) when idle and `loadFailed` | label and tone class | ignore the prop |
| pill still reads "ready" when ready and "Voice engine not running" when unreachable, with `loadFailed` set | the two labels | apply `loadFailed` before the state check |
| Layout passes `loadFailed` to the pill | the source of the `<AsrStatusBadge` mount contains the prop | remove the prop |

- **Acceptance:** (a) `npx vitest run src/lib/use-tts-lifecycle.test.ts src/components/AsrStatusBadge.test.tsx src/components/layout.test.tsx` is green; (b) `npm run typecheck` is clean with no edit to `src/views/generation.tsx` or `src/routes/index.test.tsx`; (c) the existing five `AsrStatusBadge` tests pass unmodified.
- **Not in scope:** the banner; the settings row; showing the pill when ASR QA is off; the mock health.

### Task 4. Banner row with per-model dismissal

- **Touches `server/tts-sidecar/**`:** no.
- **What:** the banner prop, the row, `asrLoadFailureText`, dismissal by model name, the Layout mount gate and prop. As "Frontend: banner row" above.
- **Files:** `src/components/tts-notice-banner.tsx` (props `:37-63`, state `:109`, early return `:129-131`, the row beside `:172-187`). `src/components/layout.tsx` (`:2478-2487`). Tests: `src/components/tts-notice-banner.test.tsx` (a new `describe` after the #4961 block at `:168`), `src/components/layout.test.tsx` (beside `:7187-7229`).

| Test | Asserts | Mutation |
|---|---|---|
| renders one alert row naming the model and the setting | exactly one `role="alert"` element with the text; it contains `basee`, `qa.asr.model` and "Content-QA (Whisper) model" | remove the model from the copy |
| renders nothing when the prop is `null` and nothing else is set | container empty | render the row unconditionally |
| **re-rendering with the same model ten times shows one row; after Dismiss, ten more re-renders show none** | the once-per-model rule (the test the issue asks for) | remove the dismissed-name comparison, or reset the dismissal on every prop change |
| a different model after a dismissal shows the row again | `basee` dismissed, `basse` shown | key the dismissal on "any failure" instead of the name |
| a remount shows a dismissed row again | unmount, mount with the same prop: row present | persist the dismissal in `localStorage` |
| the dismiss button has the touch-target classes and an accessible name | `min-h-[44px] min-w-[44px]` and `aria-label` | n/a (style pin) |
| a 120-character model name does not force a single line | the row keeps `max-w-prose` and the text span can wrap (`break-words`) | drop the wrap class |
| Layout mounts the banner for a load failure when no TTS controls show, and passes the prop | source pin on the gate and the prop, plus one render in the style of `layout.test.tsx:7214-7229` | drop the new term from the mount gate; remove the prop |

- **Acceptance:** (a) `npx vitest run src/components/tts-notice-banner.test.tsx src/components/layout.test.tsx` is green; (b) every existing banner test passes unmodified; (c) `npm run typecheck` is clean; (d) the copy was run through the `castwright-voice` skill and still names the value, the label and the key.
- **Not in scope:** gating on `asr.enabled` (decision 4); persisted dismissal (decision 2); a toast; any change to the other banner rows.

### Task 5. Inline warning on the `qa.asr.model` row

- **Touches `server/tts-sidecar/**`:** no.
- **What:** the `warning` prop on `OverrideRow`, the `asrModelLoadFailed` helper, the outlet-context read in `AdvancedView`. As "Frontend: inline warning on the settings row" above.
- **Files:** `src/components/settings/override-row.tsx` (props `:604-637`, the `describedBy` wiring `:731`, the new line above `:770`). `src/views/advanced.tsx` (helper beside `:82`; context read in the component body near `:248-254`; the prop at `:607-621`). `src/components/tts-notice-banner.tsx` (the second copy function, beside `asrLoadFailureText`). Tests: `src/components/settings/override-row.test.tsx`, `src/views/advanced.test.tsx`.

| Test | Asserts | Mutation |
|---|---|---|
| `OverrideRow` renders the warning line when `warning` is set | one `role="status"` element with the text and `data-testid="knob-warning-qa.asr.model"`; the input's `aria-describedby` contains its id | do not render the prop |
| `OverrideRow` renders no warning line without the prop | no such element; `aria-describedby` absent | render an empty line unconditionally |
| warning and save error together | both lines present; `aria-describedby` lists both ids; `aria-invalid` is true only because of the error | overwrite `describedBy` with the warning id alone |
| `asrModelLoadFailed` truth table | `('basee','basee')` true; `(' basee ','basee')` true; `('','base')` true; `('base','basee')` false; `('Basee','basee')` false; `('basee',null)` false | drop the trim; drop the empty-means-base rule; lower-case both sides |
| `AdvancedView` inside a router whose parent passes `ttsLifecycle.asr.loadFailedModel: 'basee'` as outlet context, config `qa.asr.model = 'basee'` | the warning shows on that row and on no other row | pass `warning` to every row; skip the context read |
| same, config `qa.asr.model = 'base'` | no warning | compare against a constant |
| `AdvancedView` rendered bare (no router), as the existing tests do | renders, no warning | dereference the context without the null guard |

- **Acceptance:** (a) `npx vitest run src/components/settings/override-row.test.tsx src/views/advanced.test.tsx` is green; (b) every existing test in both files passes unmodified, with `renderView` (`advanced.test.tsx:164-183`) unchanged; (c) `npm run typecheck` and `npm run lint` are clean; (d) `override-row.tsx` still imports nothing from `store/` or `react-router`.
- **Not in scope:** a second health poll or a health fetch from the view; a dismiss control on the warning; warnings for any other knob; validating the value at save; changing the row's help text.

### Task 6. Documentation and bookkeeping

- **Touches `server/tts-sidecar/**`:** no.
- **What and files:**
  - `docs/wiki/Advanced-Settings.md:311`: extend the row for "Content-QA (Whisper) model" with the failure timing: the name is not checked at save or at sidecar start; a name that cannot be loaded is reported under the top bar and on this row after the first speech check tries to use it (within about 30 s), and the chapter still renders without the check.
  - `docs/release-notes-next.md` (technical) and `RELEASE_NOTES.md` (brand voice): one entry each.
  - `docs/testing/onbox-acceptance-register.md`: add the row in "On-box acceptance" below to Group A, with the ID taken from the group's `next-id` marker (`:76`, `A139` when this plan was written; re-read it at the time), bump the marker, update the group's count in "At a glance"; run `npm run register:build`.
  - `docs/testing/onbox-acceptance-register-live-view.html`: add the row; publish per `docs/testing/onbox-acceptance-register-publishing.md` after `npm run check:onbox-register -- --against-published <file>`.
  - This plan: replace `A*NNN*` with the real ID; `docs/features/INDEX.md` entry updated.
- **Acceptance:** (a) `npm run check:onbox-register` is green; (b) `npm run check:plan-numbers` and `npm run check:register-citations` are green; (c) the wiki row names the top bar and the row warning; (d) the live view was published to the register's recorded URL and the PR body says so.
- **Not in scope:** running the on-box acceptance (it converts into the row); moving this plan to `archive/`.

No e2e spec is planned. The e2e harness runs in mock mode, where sidecar health is an in-process stub (`src/lib/api.ts:9303`) with no per-test override (no file under `e2e/` references sidecar health). The Layout-to-banner wiring is pinned by Task 4's layout test and the outlet-context-to-row wiring by Task 5's router test.

## On-box acceptance (real sidecar, no GPU needed)

**One register row is owed, added by Task 6.** Unit tests fake `faster_whisper`, so they cannot prove what the real library does with a bad name. Row text (Group A):

> ### A*NNN* · An unloadable `qa.asr.model` is reported once, on the top bar and on its settings row, and the chapter still renders ([#2131](https://github.com/dudarenok-maker/Castwright/issues/2131), plan [300](../features/300-asr-model-error-surfacing.md)) · **a real sidecar with `faster-whisper` installed; CPU ASR is enough; one short book**
>
> The sidecar now records a Whisper model that fails to load and the app shows one line under the top bar and a warning on the setting's row. The unit tests fake the Whisper library, so they do not prove that a real bad name raises at load, raises quickly, and is caught where the code expects.
>
> **Owed:**
>
> - Set "Content-QA (Whisper) model" to `basee`, turn "ASR QA enabled" on, restart the sidecar, render one chapter of *The Coalfall Commission*. The chapter must complete. Within about 30 s of the speech check starting, exactly one amber line appears naming `basee` and `qa.asr.model`, and the pill reads "Whisper ASR failed to load". Record how long the failing `/transcribe` took.
> - Open Advanced Configuration: the "Content-QA (Whisper) model" row shows the warning line and no other row does. Type `base` into the field and leave it: the row's warning goes, the line under the top bar stays.
> - Set it back to `basee` and render a second chapter: still one line, not one per sentence. Dismiss it: it does not come back during that chapter. Reload the page: it is back.
> - Turn "ASR QA enabled" off without restarting the sidecar: the line and the row warning still show.
> - Set the model to `base`, restart the sidecar: the line and the warning are gone, and the next rendered chapter has ASR verdicts in its segments.
> - Repeat the first step with a repo-style name that does not exist (`nobody/not-a-real-whisper-model`). Record whether the failing call returns before the ASR verify timeout or is cut off by it. If it is cut off, the line never appears for this shape and a follow-up is owed (see plan 300, "Unverified assumptions" 2).
>
> **Setup:** any box with the sidecar venv bootstrapped. No GPU. Low effort, about 25 minutes.
>
> **Criteria:** this row; plan 300.

## Test plan

### Automated coverage

- Pytest sidecar (`server/tts-sidecar/tests/test_transcribe.py`): the seven Task 1 tests.
- Vitest server (`server/src/routes/sidecar-health.test.ts`): the two Task 2 tests. `server/src/tts/synthesise-chapter-asr.test.ts:314` and `:452` unchanged and green (#2011 contract).
- Vitest frontend: `use-tts-lifecycle.test.ts`, `AsrStatusBadge.test.tsx`, `layout.test.tsx` (Task 3 and 4), `tts-notice-banner.test.tsx` (Task 4), `override-row.test.tsx`, `advanced.test.tsx` (Task 5).
- Untested by automation: the real `faster-whisper` failure shape and timing. Covered by the on-box row.

### Manual acceptance walkthrough

Mock mode cannot show this (mock health has no failure). Use the real backend, per the on-box row above.

## Out of scope

- Validating `qa.asr.model` at save or at sidecar start (ruled out on the issue).
- Any change to #2011's catch, its abandon threshold or its log lines.
- A Node-side hold of the failed name across sidecar restarts (decision 1).
- Persisted dismissal (decision 2).
- Classifying the load failure (typo vs. offline vs. out of memory) or showing the exception text in the UI.
- Surfacing `model.transcribe` failures, `whisper_import_ok: false`, or the same treatment for the speaker-embedding engine.
- A toast or a generation-stream event.
- Marking the QA report or the chapter as "speech check did not run" beyond what `qa-report` already shows.

## Self-review: unverified assumptions

Not verifiable from the code in this repo:

1. **A bad name raises inside `WhisperModel(...)`, not later.** The code's own docstring says the constructor downloads the weights (`main.py:9768-9769`), but the `faster-whisper` source was not read. If resolution were lazy, the field would never be set. Checked by on-box step 1.
2. **The failing load returns quickly.** For a repo-style name the library may wait on the network. The ASR call is wrapped in `withCallTimeout('asr-verify', ...)` inside `withRecycleRecovery` (`synthesise-chapter.ts:3186-3201`); if the load is still running when that timeout fires, recovery may restart the sidecar before the exception is ever raised, and the field is lost. A bare name such as `basee` is expected to fail at once without the network (from memory of the library, not verified). Checked by on-box steps 1 and 6. If step 6 fails, the follow-up is a sidecar-side decision (a timeout on the load, or recording the attempt before it starts) and needs its own design note.
3. **What the library raises for an offline box with a valid, uncached name.** Assumed to raise at construction like a typo. The design does not depend on telling them apart.
4. **`useOutletContext` returns `undefined` rather than throwing when there is no router.** Task 5 relies on it for the bare-render tests. The Generate view documents and uses exactly this (`src/views/generation.tsx:1615-1620`), but the worktree has no `node_modules`, so the library source was not read. Task 5's bare-render test settles it; if it throws, the fix is a small wrapper in `advanced.tsx`, still inside Task 5.
5. **Recycle frequency.** The size of the "gap after a restart" cost depends on how often the sidecar recycles mid-book, which was not measured.

Choices made here without asking, because one side is clearly cheaper and easy to change later: amber rather than rose for the banner row; a flat `asr_load_failed_model` string rather than an object with a `kind`; both copy functions living in the banner component; the settings-row warning having no dismiss control (it is tied to the field's value, and goes when the value changes); an exact, case-sensitive comparison for the settings row.

## Ship notes

(Filled in when status flips to `stable`.)
