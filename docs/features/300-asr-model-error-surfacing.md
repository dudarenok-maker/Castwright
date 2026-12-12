---
status: active
shipped: null
owner: null
---

# Surfacing a Whisper model that cannot load (`qa.asr.model`)

> Status: active (design settled by the owner on 2026-12-04; tasks 1 to 8 committed on `fix/sidecar-2131-asr-model-load-error`, not merged; on-box row A141 discharged 2026-12-11, removed from the register)
> Key files: `server/tts-sidecar/main.py`, `server/src/tts/transcribe-client.ts`, `server/src/routes/sidecar-health.ts`, `server/src/routes/diagnostics.ts`, `src/lib/api.ts`, `src/lib/use-tts-lifecycle.ts`, `src/components/AsrStatusBadge.tsx`, `src/components/tts-notice-banner.tsx`, `src/components/layout.tsx`, `src/components/settings/override-row.tsx`, `src/views/advanced.tsx`
> URL surface: none new (a notice row under the top bar on every stage, and a warning line on one row of `#/advanced`)
> OpenAPI ops: none. `GET /api/sidecar/health` is not an `openapi.yaml` path (it is only named in four descriptions, `openapi.yaml:4374`, `:4437`, `:6547`, `:9962`); its type is hand-written at `src/lib/api.ts:7329`.
> Issue: [#2131](https://github.com/dudarenok-maker/Castwright/issues/2131). Refs #2011, #2008.

This is the design pass the issue's second comment asks for. The issue's first comment (2026-08-06) decided **what**: keep #2011's non-fatal skip, show one operator-visible error per model name, no startup probe. This plan decides **where** it surfaces and gives the task breakdown. The owner's four choices on the draft (issue comment "Owner choices on the draft plan (2026-12-04)") are applied as settled. The adversarial review of this plan (2026-12-04, 15 findings) is folded in; its first finding changed the plan's scope, and the owner settled the resulting choice the same day (decision 5).

## Benefit / Rationale

- **User:** a mistyped Whisper model name stops being silent, and stops failing the chapter. One line under the top bar names the bad value and the setting to fix, and the setting's own row in Advanced Configuration carries a warning while its value is the one that failed.
- **Technical:** the sidecar records the one fact only it can know (the model failed to *load*, as opposed to one transcribe failing), tells the caller so in a fixed body, and reports it on the health poll the app already makes. No new endpoint, no new poll, no new event channel.
- **Architectural:** it extends an existing pattern (a sticky, real-attempt fact on `/health`, as `whisper_import_ok` already is, `server/tts-sidecar/main.py:12181`) and an existing surface (a server-reported condition row in `TtsNoticeBanner`, as `coquiExtras` already is, `src/components/tts-notice-banner.tsx:49-52`).

## The problem, with evidence

1. `qa.asr.model` is a free-text string knob with no `pattern` (`server/src/config/registry.ts:503-512`). Saving any value succeeds. It is `apply: 'restart-sidecar'`, and the restart is a manual button (`src/store/config-slice.ts:249-254`, `src/components/settings/restart-sidecar-banner.tsx:24-31`).
2. The sidecar reads it once, at engine construction: `self._model_name = (os.environ.get("ASR_MODEL", "base").strip() or "base")` (`server/tts-sidecar/main.py:9627`). Nothing validates it at start. Node passes the resolved knob as `ASR_MODEL` on every spawn, and leaves it unset when the knob is at its default so the sidecar's own `"base"` applies (`server/src/tts/spawn-sidecar.ts:596-599`).
3. The value is first used when `_ensure_loaded` constructs `WhisperModel(self._model_name, ...)` (`main.py:9718-9722`), on the first `/transcribe`. `transcribe()` calls `_ensure_loaded` twice before it touches the model (`main.py:9774`, `:9788`), so a load failure always raises before inference (`main.py:9803`). Read in `faster-whisper` 1.2.1 (the version installed in the sidecar venv): a bare name that is not a known size raises `ValueError` at once with no network call (`faster_whisper/utils.py:81-89`); a name containing `/` goes to `snapshot_download` (`faster_whisper/transcribe.py:681-687`); an existing directory is passed to ctranslate2 and fails there (`transcribe.py:678-679`). All three are inside the constructor.
4. The route catches every exception, logs it, and answers a fixed body: `{"detail": "Internal error."}` with status 500 (`main.py:13685-13694`). The exception text never leaves the sidecar log, on purpose.
5. Node therefore sees only `TTS sidecar /transcribe returned 500: {"detail":"Internal error."}`, marked `transient: true` because the status is 5xx (`server/src/tts/transcribe-client.ts:131-137`). **Node cannot tell "the model cannot load" from "this one transcribe failed".**
6. **In a real render the chapter fails; it does not finish with the check skipped.** #2011's catch (`server/src/tts/synthesise-chapter.ts:3229-3258`) sits outside `withRecycleRecovery`, which wraps the ASR call (`synthesise-chapter.ts:3186-3201`). That wrapper treats any `transient` error as a sidecar recycle: it calls `onRecoverRecycle` and tries again, and after the budget is spent it throws `RecycleStormError` (`synthesise-chapter.ts:2259-2281`). The generation route always supplies `onRecoverRecycle` with a budget of 2 (`server/src/routes/generation.ts:741`, `:2400-2401`). #2011's catch re-throws `RecycleStormError` on purpose (`synthesise-chapter.ts:3244`). The route then fails the chapter with the "sidecar recycled, likely thrashing" text and pauses the queue (`generation.ts:2814-2823`, `:3019`). Each `onRecoverRecycle` also waits for sidecar readiness first.

   Measured on 2026-12-04 with a temporary test beside `synthesise-chapter-asr.test.ts` (two sentences, a `transcribeFn` that throws `Object.assign(new Error('TTS sidecar /transcribe returned 500: ...'), { transient: true })`, an `onRecoverRecycle` spy, `maxRecycleRecoveries: 2`; the file was deleted after the run):

   `PROBE_RESULT {"out":{"ok":false,"name":"RecycleStormError","message":"The TTS sidecar recycled 2× while rendering this single chapter — it is likely thrashing (host-memory leak or insufficient VRAM/RAM headroom). Stopping so the run doesn't grind. Restart the sidecar / lower concurrency, then Retry."},"transcribeCalls":3,"recoverCalls":2}`

   The two existing tests do not see this. The #2011 test (`synthesise-chapter-asr.test.ts:314`) and the F3 test (`:452`) throw a plain `Error` with no `transient` flag and pass no `onRecoverRecycle`. The hung-call test (`:271`) shows the same storm shape for a timeout.
7. `/health` reports only `asr_loaded` and `asr_device` for ASR (`main.py:12185-12186`), forwarded as `asrLoaded` / `asrDevice` (`server/src/routes/sidecar-health.ts:536-538`). With a bad name the top-bar pill reads "Whisper ASR idle" for ever (`src/lib/use-tts-lifecycle.ts:336-341`, `src/components/AsrStatusBadge.tsx:28-34`), and the diagnostics ASR row always reads `ok` (`server/src/routes/diagnostics.ts:224-254`).
8. Node has a filesystem probe for the configured model's weights (`whisperModelPresent`, `server/src/tts/whisper-install-detect.ts:49`). It cannot stand in for this design: a missing snapshot is also the normal state of a valid model that has not been downloaded yet.

Points 5 and 6 fix where the state must be recorded and classified: **in the sidecar, at the load**. Any latch placed in Node would have to guess from an opaque 500.

## Decisions (owner, 2026-12-04)

1. **Reset rule: sidecar-only state.** The row shows what the running sidecar last failed on. Node holds nothing. After saving a fix but before restarting, the banner still names the old value, because that is still what the sidecar is using. The state is empty after any sidecar restart until the next failed load.
2. **Dismissal: dismissible for this page load.** The banner row has a close button. A reload shows it again while the sidecar still reports the failure. Nothing is persisted.
3. **Settings row: yes.** The "Content-QA (Whisper) model" row in Advanced Configuration also shows a small inline warning when its effective value is the name that failed.
4. **When ASR QA is off: always shown.** The banner row and the settings-row warning show whenever the sidecar reports the failure, whatever `qa.asr.enabled` is. Caption export and clone ingest also call `/transcribe` (`server/src/export/caption-cues.ts:166`, `server/src/tts/clone-ingest.ts:62`).

5. **Chapter-failure fix: the sidecar marks a load failure and the server treats it as permanent.** The issue's decision says "the chapter render still completes" and treats that as already true. It is not (problem point 6), so the plan makes it true before it surfaces anything. `/transcribe` answers `{"detail": "Internal error.", "asrLoadFailed": true}` (still 500, still no exception text) when the model construction failed for a reason about the model's name or weights (an allow-list of failure shapes in `_ASR_MODEL_FAILURE_RE`: invalid model size, repository or revision not found, a malformed repo id, unreadable or unsupported `model.bin`). Out-of-memory, device and compute-type failures, and any shape the list does not name, keep the plain 500 and the retry, because they are about the machine, not `qa.asr.model`. `transcribe-client.ts` marks that one body `transient: false`. `withRecycleRecovery` then re-throws at once (`synthesise-chapter.ts:2271`), #2011's catch returns `null`, and F3's guard skips the check after three failures in a row (`synthesise-chapter.ts:3249`); the chapter completes. Every other 500, including one from a sidecar that is really mid-restart, is still retried. This is Task 1. It replaces two lines of the first draft: "no file on the render path is edited" and "the `/transcribe` 500 body is unchanged". The alternative, taking the ASR verify call out of recycle recovery for every 5xx answer, was rejected because a real mid-restart 500 would then be skipped instead of retried.

Nothing is left open with the owner.

## Channels considered

**A. Sidecar health field, shown as a banner row (chosen).** The only layer that can tell a load failure from a transcribe failure records it. The state is true for as long as the problem is, clears itself when a load succeeds, survives a page reload, and shows in every tab and on every device. It reuses the 30 s poll (`src/lib/use-tts-lifecycle.ts:291`). There is no emitter that could fire per sentence. Cost: up to 30 s before the row appears.

**B. A toast through `src/store/notifications-slice.ts` (rejected).** Toasts live in one tab's memory and are gone on reload while the misconfiguration stays. It needs a new server-to-client event and a Node-side latch.

**C. A generation SSE event plus a line on the Generate view (rejected).** Only visible on one book's Generate view while the stream is live. Captions and clone ingest would not be covered.

## Design: exact contract

An unloadable `qa.asr.model` is **engine state**, not an event. It is recorded where it is known, reported on the existing poll, and shown for as long as it is true.

### Sidecar (`server/tts-sidecar/main.py`)

- A new exception class beside `WhisperEngine`: `AsrModelLoadError(RuntimeError)`. Its message is `Whisper model '<name>' failed to load: <original text>`, so the route's existing CUDA-poison pattern match on the text (`:13687-13693`) still works.
- New attribute on `WhisperEngine`, set in `__init__` (`:9611-9643`): `self._load_failed_model: Optional[str] = None`.
- In `_ensure_loaded`, the `WhisperModel(...)` construction (`:9718-9722`) is wrapped: on an `Exception` whose text matches `_ASR_MODEL_FAILURE_RE` (a positive allow-list, so an unknown shape fails transient), set `self._load_failed_model = self._model_name` if no model is loaded, then `raise AsrModelLoadError(...) from e`. Any other `Exception` re-raises unchanged and records nothing. On success, set `self._load_failed_model = None` next to the existing `self._device = dev` (`:9724`).
- Only the model construction is wrapped. **Not** the `faster_whisper` import (`:9685-9703`; a broken package is already reported by `whisper_import_ok`), and **not** `model.transcribe` (`:9803`). A failure during inference never sets the field and never produces the load-failure body.
- **Overlapping cold loads.** `_ensure_loaded` takes no lock (`:9672-9725`) and the route runs it on worker threads (`:13677-13684`), so two first calls can both construct a model; one can fail after the other succeeded. Two guards: the early return at `:9673-9674` clears the field when a model is loaded, and `/health` reports `null` whenever a model is loaded.
- `_drop_model_locked` (`:9836-9854`), `unload` and idle-evict do not touch the field. They return early when no model is loaded (`:9846-9847`, `:9897`), which is the only state in which the field can be set.
- `/health` gains one key beside `asr_loaded` (`:12185`): `"asr_load_failed_model"`, the recorded name or `null` (and `null` when `ASR._model is not None`). **No exception text is added to `/health`**, matching the rule at `main.py:12201-12204`.
- `/transcribe` (`:13685-13694`): after the poison branch, an `AsrModelLoadError` answers `{"detail": "Internal error.", "asrLoadFailed": true}` with status 500. Every other exception, a CUDA out-of-memory or compute-type construction failure included, keeps `{"detail": "Internal error."}`.

| Event | `_load_failed_model` |
|---|---|
| Process start | `None` |
| `WhisperModel(...)` raises, no model loaded | the model name |
| `WhisperModel(...)` raises again (every later call) | unchanged, same name |
| `WhisperModel(...)` succeeds later (e.g. a damaged model file was replaced on disk) | `None` |
| `WhisperModel(...)` raises while another thread's load has already succeeded | not set; `/health` reports `null`; the next call clears any stale value |
| `faster_whisper` import fails | unchanged |
| GPU admission answers `noCapacity` before the load (`main.py:13672-13673`) | unchanged |
| `model.transcribe` raises | unchanged |
| unload / idle-evict | unchanged |
| sidecar restart (which is how a changed `qa.asr.model` takes effect) | `None` |

### Server

- `server/src/tts/transcribe-client.ts:131-137`: when the answer is a 500 whose JSON body has `asrLoadFailed === true`, the thrown error carries `transient: false` and `code: 'asr-model-load-failed'`. Any other non-OK answer is unchanged. The two other callers (`server/src/export/caption-cues.ts:166`, `server/src/tts/clone-ingest.ts:62`) receive the same error with the new flag; the task checks neither retries on `transient`.
- `server/src/routes/sidecar-health.ts`: `SidecarHealthBody` gains `asr_load_failed_model?: string | null` beside `asr_device` (`:160`); `SidecarHealthResult` gains `asrLoadFailedModel?: string | null` beside `asrDevice` (`:423`); `probeSidecarHealth` forwards it beside `asrDevice` (`:538`): a non-empty string passes through, anything else becomes `null`.
- `server/src/routes/diagnostics.ts:224-254`: when the sidecar is reachable and `asrLoadFailedModel` is set, the ASR row is `status: 'warn'` with a detail naming the model, whether or not ASR QA is enabled (decision 4). The row's comment "never a `fail` row" stays true.
- `synthesise-chapter.ts` and `segment-asr-qa.ts` are not edited.

### Frontend: health type, hook, dismissal, status pill

- `SidecarHealth` (`src/lib/api.ts`, beside `asrDevice` at `:7394`) gains `asrLoadFailedModel?: string | null`.
- `AsrLifecycle` (`src/lib/use-tts-lifecycle.ts:86-92`) gains three optional members: `loadFailedModel?: string | null` (what the sidecar reports), `loadFailureToShow?: string | null` (the same, or `null` when that name was dismissed), and `dismissLoadFailure?: () => void`. They are optional so the inert stub (`src/views/generation.tsx:120`) and existing test literals need no edit.
- **Dismissal lives in the hook, not in the banner** (decision 2). The banner unmounts whenever nothing is left to show (`layout.tsx:2478`), and one unreachable poll makes the field `null`; state inside the banner would be lost and the dismissed row would come back. The hook holds `dismissedAsrModel` in a `useState` beside its other notice state and sets it to the current name in `dismissLoadFailure`. It is not cleared when the reported name goes `null`. A different name shows at once. A page reload remounts the hook and shows the row again.
- `AsrStatusBadge` gains a `loadFailed?: boolean` prop. When true and the state would otherwise be idle, the pill reads "Whisper ASR failed to load" in the rose tone, and its `aria-label` (`src/components/AsrStatusBadge.tsx:38`) reads "Whisper ASR failed to load" as well. `ready` and `unreachable` are unchanged. `layout.tsx:2080` passes `loadFailed={ttsLifecycle.asr.loadFailedModel != null}`. The pill is only mounted when `showTtsControls` is true and ASR QA is enabled (`layout.tsx:2004`, `:2079`); the banner row is what covers the other cases.

### Frontend: banner row

- `TtsNoticeBanner` gains two props, `asrLoadFailedModel?: string | null` and `onDismissAsrLoadFailure?: () => void`, and one amber `role="alert"` row, styled like the `tripNotice` row (`src/components/tts-notice-banner.tsx:172-187`). The banner holds no state for this row. The copy lives in this component as one exported function, `asrLoadFailureText(model)`.
- The early return (`tts-notice-banner.tsx:129-131`) gains the new row as one more thing that keeps the banner mounted.
- `layout.tsx:2478`: the mount gate becomes `showTtsControls || ttsLifecycle.sidecarHealth?.coquiExtras || ttsLifecycle.asr.loadFailureToShow`; the banner gets `asrLoadFailedModel={ttsLifecycle.asr.loadFailureToShow ?? null}` and `onDismissAsrLoadFailure={ttsLifecycle.asr.dismissLoadFailure}`. The gate does not read `asr.enabled` (decision 4).

**Copy contract.** The wording is settled at implementation through the `castwright-voice` skill. It must:

- name the offending value, and the setting by label and by key;
- not say or imply the name is misspelt; it must name both causes that can reach this surface, a wrong name and damaged or unsupported model files, and must not name the network or a download (those failures are retried and never show it, decision 5);
- not say "speech checks are off": the failure can come from caption export or clone ingest with ASR QA disabled;
- say chapters still render only because Task 1 makes that true; if Task 1 is dropped or changed, that sentence goes.

Draft:

> The Whisper model "basee" could not be loaded, so nothing can be transcribed with it. The name may be wrong, or the model's files may be damaged or unsupported. Check "Content-QA (Whisper) model" (`qa.asr.model`) in Advanced Configuration; if you change it, restart the voice engine. Chapters still render, without the transcript check.

### Frontend: inline warning on the settings row (decision 3)

How the row is built today: `AdvancedView` maps every descriptor to a presentational `OverrideRow` (`src/views/advanced.tsx:607-621`). `OverrideRow` takes props only and has no slice access (`src/components/settings/override-row.tsx:1-3`). The view already decorates a row with runtime state it holds itself: `deriveStaleReason` (`advanced.tsx:82-90`) turns GPU residency into `value.staleReason`, which the row renders as a badge (`override-row.tsx:706-713`). The row already has a full-width message line under the control, the save-error region (`override-row.tsx:770-784`).

How the view can read sidecar health: `Layout` owns the only `useTtsLifecycle()` call and hands it to every route through the outlet context (`src/components/layout.tsx:155`, `:178`, `:2507`). The Generate view reads it with `useOutletContext<LayoutContext | null>()` and falls back when mounted outside a Layout (`src/views/generation.tsx:1615-1620`). `AdvancedView` is a route under the same Layout (`src/routes/index.tsx:552-565`, `:1474`). Reading the context there adds no poll, which keeps the one-poll rule (`src/lib/use-tts-lifecycle.ts:12-21`).

The design:

- `AdvancedView` reads `useOutletContext<LayoutContext | null>()` and takes `outletCtx?.ttsLifecycle?.asr?.loadFailedModel ?? null`. Every step is optional-chained: outside a router `useOutletContext` returns `null` (the existing tests render the view bare, `src/views/advanced.test.tsx:177-181`), and a test router may pass a partial context.
- A pure exported helper beside `deriveStaleReason`: `asrModelLoadFailed(effective: unknown, failedModel: string | null): boolean`. It is true when `failedModel` is set and equals the row's effective value after the same normalisation the sidecar applies at `main.py:9627`: `String(effective).trim()`, with an empty result read as `"base"`. The comparison is exact (case-sensitive).
- `OverrideRow` gains one optional prop, `warning?: string | null`. When set it renders one line under the control row and above the save-error region: `<p role="status" id="knob-warning-<key>" data-testid="knob-warning-<key>">` in the amber text tone the locked save error already uses (`override-row.tsx:778`). The control's `aria-describedby` (`override-row.tsx:731`) lists the warning id as well as the error id when both are present. `aria-invalid` stays tied to the save error only.
- `AdvancedView` passes `warning` only for the `qa.asr.model` descriptor, and only when `asrModelLoadFailed(value.effective, failedModel)` is true. The text comes from a second exported function next to `asrLoadFailureText`.
- The warning uses the raw `loadFailedModel`, not `loadFailureToShow`: it is not dismissible and does not follow the banner's dismissal. It goes away when the field no longer holds the failed name or when the sidecar stops reporting the failure. It shows on an env-locked row too.

Draft copy (same copy contract):

> The voice engine could not load this model. Transcript checks are skipped until it loads.

### How this meets the issue's five constraints

1. **Once per model name, not per segment.** The surface is a state row, not an emitted event. A dismissed name stays dismissed across polls and across the banner unmounting.
2. **Resets when `qa.asr.model` changes.** Per decision 1: the field names the model the *running* sidecar is using, and the new process starts with the field empty. The settings-row warning clears earlier, as soon as the saved value differs from the failed name.
3. **The chapter render completes.** Not true today (problem point 6). Task 1 makes it true for a load failure and pins it with a test that uses the real error shape. #2011's catch and its two tests are not edited.
4. **Unresolvable vs. one failed transcribe.** Decided by *where* the exception is raised (model construction vs. inference) AND by an allow-list of the construction failures that are genuinely about the model name or weights (`_ASR_MODEL_FAILURE_RE` in `main.py`: invalid model size, repository or revision not found, a malformed repo id, unreadable or unsupported model files). The operator ruled (2026-12-05) that only those become the permanent failure. A typo or bad weights recurs for every segment until fixed, so it is permanent. A device, compute-type or CUDA out-of-memory load failure, and a weights download that cannot reach the Hub (`LocalEntryNotFoundError`: the box is offline, or a valid model is not yet downloaded), are about the machine or the network, not the setting. They stay transient: retried through the recycle budget, no failed name recorded, no banner, no row warning.
5. **Names the value and the setting.** In the banner copy.

### Accepted costs

- **Up to 30 s delay** before the row appears (the poll interval).
- **Gap after a sidecar restart** (decision 1). The new process reports no failure until its first failed load.
- **A row can outlive its relevance** if the operator turns ASR QA off without restarting the sidecar (decision 4). It is dismissible, and the next restart clears it.
- **Three failed loads per chapter** before F3 gives up. For a bare bad name each is immediate. For a repo-style name each may wait on the network; the on-box row records how long.

## Architectural impact

- **New seams:** one sidecar exception class and attribute, one `/health` key, one `/transcribe` body flag, one client error code, one forwarded field, one diagnostics state, three hook members, one badge prop, two banner props, one `OverrideRow` prop, one outlet-context read in `AdvancedView`, one mock seed global. No env var, no registry knob, no endpoint, no slice.
- **Invariants preserved:** the one-poll rule; no raw exception text on `/health` or in a `/transcribe` body; `OverrideRow` stays props-only. The cast/book lock rules are not involved (no workspace write).
- **Changed on purpose:** a `/transcribe` load failure is no longer `transient` to Node.
- **Migration:** none. An older sidecar omits both keys; Node reads `null` and keeps today's behaviour.
- **Reversibility:** revert the PR. Nothing persists.

## Invariants to preserve

1. A non-transient `verify()` failure in the ASR pass returns `null` and the chapter completes: `server/src/tts/synthesise-chapter.ts:3232-3258`. Pinned by `server/src/tts/synthesise-chapter-asr.test.ts:314` (#2011) and `:452` (F3). Both stay green **unmodified**. They do not cover the real sidecar error shape; Task 1's new test does.
2. `RecycleStormError` still passes through #2011's catch (`synthesise-chapter.ts:3244`), and the hung-call test (`synthesise-chapter-asr.test.ts:271`) stays green unmodified.
3. `/transcribe` answers a fixed body on failure, with no exception text: `server/tts-sidecar/main.py:13693-13694`.
4. `/health` carries no exception text: `main.py:12201-12204`.
5. `_ensure_loaded` re-raises non-`ImportError` import failures unchanged: `main.py:9697-9698`.
6. `asrEnabled` comes from Node's config, not the sidecar body: `server/src/routes/sidecar-health.ts:536`.
7. The banner renders nothing when it has nothing to show: `src/components/tts-notice-banner.tsx:129-131`.
8. `OverrideRow` has no slice or context access: `src/components/settings/override-row.tsx:1-3`.

## Task breakdown

Eight tasks, in this order. Each task is one commit: one change, its tests, and its mutation check (apply each listed mutation by hand, see the named test go red, revert; name the mutations in the commit message). All eight ship in **one PR** (`fix(sidecar,server,frontend): ...`, `Closes #2131`), review depth `high` (multi-scope). Branch: `fix/sidecar-2131-asr-model-load-error`. Every task leaves the tree green on its own.

**Push note.** Tasks 1 and 2 touch `server/tts-sidecar/**`. Any push whose commits include either makes `pre-push` run the scope-gated `test:sidecar` step (about 7 minutes). In a worktree with no `server/tts-sidecar/.venv` that step prints a SKIP banner and exits 0, which proves nothing. The sidecar tasks' acceptance therefore requires the pytest output itself (below). Tasks 3 to 8 touch no sidecar file.

**Sidecar pytest command (Tasks 1 and 2).** With the worktree's `server/tts-sidecar` as the working directory, using the primary checkout's venv interpreter: `C:\Claude\Projects\Audiobook-Generator\server\tts-sidecar\.venv\Scripts\python.exe -m pytest tests/test_transcribe.py -m "not golden" -v`. The task report must paste the lines showing each named test as `PASSED`. `npm run test:sidecar` is not accepted as evidence.

**Sidecar fixture notes (Tasks 1 and 2).** `asr_client` builds its `WhisperEngine` when the fixture runs (`server/tts-sidecar/tests/test_transcribe.py:579-585`), so setting `ASR_MODEL` in the test body is too late: set `engine._model_name = "basee"` directly, or add a fixture that sets the env var first. `fake_whisper_module`'s model never raises from its constructor (`test_transcribe.py:76-110`): a failing load needs `sys.modules["faster_whisper"].WhisperModel` replaced (via `monkeypatch.setattr`) with a class whose `__init__` raises, or raises on the first call only.

### Task 1. A Whisper load failure no longer fails the chapter (decision 5)

- **Touches `server/tts-sidecar/**`:** yes.
- **What:** `AsrModelLoadError`, the wrap around the model construction that raises it, the distinct `/transcribe` body, and the client marking that body non-transient. No `/health` change and no recorded name yet.
- **Files:** `server/tts-sidecar/main.py` (new class above `WhisperEngine` at `:9582`; `_ensure_loaded` `:9718-9722`; the route's `except` `:13685-13694`). `server/src/tts/transcribe-client.ts` (`:131-137`). Tests: `server/tts-sidecar/tests/test_transcribe.py` (beside the route tests at `:588-658`), `server/src/tts/transcribe-client.test.ts`, `server/src/tts/synthesise-chapter-asr.test.ts` (a new case after `:314`).

| Test | Asserts | Mutation that must turn it red |
|---|---|---|
| `test_transcribe_route_marks_a_model_load_failure` (pytest) | constructor raises: `POST /transcribe` is 500 with body exactly `{"detail": "Internal error.", "asrLoadFailed": true}` | answer the plain body for every exception |
| `test_transcribe_route_inference_failure_keeps_the_plain_body` (pytest) | constructor succeeds, `model.transcribe` raises: body exactly `{"detail": "Internal error."}` | widen the wrap to cover the whole of `transcribe()` |
| `test_transcribe_route_load_failure_body_carries_no_exception_text` (pytest) | the constructor's message contains a marker string; the response text does not | put `str(e)` in the body |
| `test_load_failure_with_poison_text_still_marks_poisoned` (pytest) | constructor raises text matching the poison pattern: 503 with `poisoned: true` | test the load-failure branch before the poison branch |
| client: a 500 with `asrLoadFailed: true` throws `transient: false`, `code: 'asr-model-load-failed'` (vitest) | both fields | leave `transient` derived from the status |
| client: a 500 with the plain body, and a 500 with a non-JSON body, still throw `transient: true` (vitest) | both cases | mark every 500 non-transient |
| **`#2131: a load-failure rejection with a recycle handler completes the chapter`** (vitest, `synthesise-chapter-asr.test.ts`) | `transcribeFn` throws `Object.assign(new Error(...), { transient: false, code: 'asr-model-load-failed' })`; `onRecoverRecycle` spy and `maxRecycleRecoveries: 2` passed; the chapter resolves with both body segments, `asr` undefined; `onRecoverRecycle` not called; with four sentences `transcribeFn` is called three times | none in this file: it pins the consumer. Its red-today twin is the next row |
| the same case with the error marked `transient: true` (vitest, kept as a documented contrast) | rejects with `RecycleStormError`, `onRecoverRecycle` called twice | n/a (records the behaviour Task 1 routes around; fails if recycle recovery stops covering transient ASR errors) |

- **Acceptance:** (a) the pytest command above shows the four named tests `PASSED` and every existing test in the file passing unmodified; (b) `npm --prefix server run test -- src/tts/transcribe-client.test.ts src/tts/synthesise-chapter-asr.test.ts` is green, with the tests at `synthesise-chapter-asr.test.ts:271`, `:314` and `:452` unmodified; (c) `grep -n "transient" server/src/export/caption-cues.ts server/src/tts/clone-ingest.ts` output is quoted in the report with one line each on what those callers do with the error; (d) `git diff --stat main -- server/src/tts/synthesise-chapter.ts` is empty; (e) each mutation was applied and reverted.
- **Not in scope:** recording the model name or `/health` (Task 2); changing the recycle budget, F3's threshold or #2011's catch; a load timeout; retry policy for captions or clone ingest.

### Task 2. Sidecar records the failed load and reports it on `/health`

- **Touches `server/tts-sidecar/**`:** yes.
- **What:** the `_load_failed_model` attribute, set in Task 1's `except` and cleared on success and on the loaded early return; the `/health` key. As "Sidecar" above.
- **Files:** `server/tts-sidecar/main.py` (`WhisperEngine.__init__` `:9611-9643`; `_ensure_loaded` `:9673-9674`, `:9718-9724`; the `/health` dict `:12185-12186`). `server/tts-sidecar/tests/test_transcribe.py` (beside `test_health_reports_asr_state` at `:658`).

| Test | Asserts | Mutation that must turn it red |
|---|---|---|
| `test_load_failure_records_the_model_name` | constructor raises, `_model_name = "basee"`: `_load_failed_model == "basee"` | delete the assignment in the `except` |
| `test_health_reports_asr_load_failed_model` | `/health` is `null` before; after a failing `POST /transcribe` it is `"basee"`; five more failing calls leave it `"basee"` | drop the key from the `/health` dict |
| `test_successful_load_clears_the_load_failure` | constructor fails once then succeeds: field goes `"basee"` then `None` | delete the reset on success |
| `test_inference_failure_does_not_record_a_load_failure` | constructor succeeds, `model.transcribe` raises: field stays `None` | set the field in the route's `except` instead of at the construction |
| `test_missing_faster_whisper_does_not_record_a_load_failure` | import fails (pattern at `:313`): field stays `None`, `whisper_import_ok` is `False` | move the wrap up to cover the import |
| `test_health_reports_null_while_a_model_is_loaded` | with a loaded model, set `engine._load_failed_model = "basee"` by hand (the overlapping-load leftover): `/health` reports `null` | report the raw attribute |
| `test_loaded_early_return_clears_a_stale_load_failure` | same setup, then one `transcribe()`: the attribute is `None` | delete the clear on the early return |
| `test_health_load_failure_carries_no_exception_text` | the exception message contains a marker string; the `/health` body does not | report `str(e)` instead of the name |

- **Acceptance:** (a) the pytest command above shows the eight named tests `PASSED` and every other test in the file passing unmodified; (b) each mutation was applied and reverted.
- **Not in scope:** the `/transcribe` body (Task 1); a lock around the cold load; classifying the failure; the speaker-embedding engine.

### Task 3. Node forwards the field and the diagnostics row warns

- **Touches `server/tts-sidecar/**`:** no.
- **What:** the two type fields, the normalising forward, and the diagnostics ASR row's `warn` state. As "Server" above.
- **Files:** `server/src/routes/sidecar-health.ts` (`:160`, `:423`, `:538`). `server/src/routes/diagnostics.ts` (`:224-254`). Tests: `server/src/routes/sidecar-health.test.ts` (beside `:170`), `server/src/routes/diagnostics.test.ts` (beside `:434-452`).

| Test | Asserts | Mutation |
|---|---|---|
| forwards `asr_load_failed_model` as `asrLoadFailedModel` | body `"basee"` gives `asrLoadFailedModel: 'basee'` | hard-code `null` in the forward |
| normalises absent / non-string / empty to `null` | three bodies (key absent, `42`, `""`), all `null` | replace the type check with `body.asr_load_failed_model ?? null` |
| diagnostics ASR row warns when the model failed to load, ASR enabled | `status: 'warn'`, detail contains `basee` | leave the row `ok` |
| diagnostics ASR row warns when the model failed to load, ASR disabled | `status: 'warn'` | check `asrEnabled` before the failure |
| diagnostics ASR row unchanged without a failure | the existing cases at `:434-452` pass unmodified | n/a |

- **Acceptance:** (a) `npm --prefix server run test -- src/routes/sidecar-health.test.ts src/routes/diagnostics.test.ts` is green; (b) `npm run typecheck` is clean.
- **Not in scope:** a Node-side hold or latch (decision 1); `openapi.yaml` (neither route's shape is in it for these fields; if `diagnostics` is, regenerate `api-types.ts` in this task).

### Task 4. Health type, hook fields with dismissal, status pill

- **Touches `server/tts-sidecar/**`:** no.
- **What:** `asrLoadFailedModel` on the client health type; `loadFailedModel`, `loadFailureToShow` and `dismissLoadFailure` on the hook; the pill's "failed to load" state with its accessible name; its wiring in Layout.
- **Files:** `src/lib/api.ts` (`:7394`, type only). `src/lib/use-tts-lifecycle.ts` (`:86-92`, `:459-463`, state beside `dismissNotices` at `:428`). `src/components/AsrStatusBadge.tsx` (`:9-38`). `src/components/layout.tsx` (`:2080`). Tests: `src/lib/use-tts-lifecycle.test.ts` (beside `:116-131`), `src/components/AsrStatusBadge.test.tsx` (beside `:20`), `src/components/layout.test.tsx` (a source pin in the style of `:7187-7200`).

| Test | Asserts | Mutation |
|---|---|---|
| hook exposes `asr.loadFailedModel` from health | `'basee'` in, `'basee'` out; absent gives `null` | return `null` unconditionally |
| **dismiss `basee`; the next poll reports `null` (or unreachable); the next reports `basee` again: `loadFailureToShow` stays `null`** | the once-per-model rule across the banner unmounting | clear the dismissed name when the reported name goes `null` |
| ten polls reporting `basee` after a dismissal keep `loadFailureToShow` `null`; `loadFailedModel` is still `'basee'` | dismissal hides the row only | make `dismissLoadFailure` a no-op; or null `loadFailedModel` on dismissal |
| a different name after a dismissal shows | `basee` dismissed, `basse` reported: `loadFailureToShow === 'basse'` | key the dismissal on "any failure" |
| a fresh hook mount shows a previously dismissed name | unmount, `renderHook` again: `loadFailureToShow === 'basee'` | persist the dismissal in `localStorage` |
| pill reads "Whisper ASR failed to load" (rose) when idle and `loadFailed`, and its accessible name is "Whisper ASR failed to load" | `getByRole('status', { name: ... })`, label, tone class | ignore the prop; leave `aria-label` on `key` |
| pill still reads "ready" when ready and "Voice engine not running" when unreachable, with `loadFailed` set | the two labels | apply `loadFailed` before the state check |
| Layout passes `loadFailed` to the pill | the source of the `<AsrStatusBadge` mount contains the prop | remove the prop |

- **Acceptance:** (a) `npx vitest run src/lib/use-tts-lifecycle.test.ts src/components/AsrStatusBadge.test.tsx src/components/layout.test.tsx` is green; (b) `npm run typecheck` is clean with no edit to `src/views/generation.tsx` or `src/routes/index.test.tsx`; (c) the existing five `AsrStatusBadge` tests pass unmodified.
- **Not in scope:** the banner; the settings row; showing the pill when ASR QA is off or when `showTtsControls` is false; the mock health.

### Task 5. Banner row

- **Touches `server/tts-sidecar/**`:** no.
- **What:** the two banner props, the stateless row, `asrLoadFailureText`, the Layout mount gate and props. As "Frontend: banner row" above.
- **Files:** `src/components/tts-notice-banner.tsx` (props `:37-63`, early return `:129-131`, the row beside `:172-187`). `src/components/layout.tsx` (`:2478-2487`). Tests: `src/components/tts-notice-banner.test.tsx` (a new `describe` after the #4961 block at `:168`), `src/components/layout.test.tsx` (beside `:7187-7229`).

| Test | Asserts | Mutation |
|---|---|---|
| renders one alert row naming the model and the setting | exactly one `role="alert"` element with the text; it contains `basee`, `qa.asr.model` and "Content-QA (Whisper) model" | remove the model from the copy |
| the copy meets the contract | the text contains neither "misspel" nor "typo" nor "Speech checks are off" nor "network" nor "download", and does say the name may be wrong or the files damaged or unsupported | reintroduce "Speech checks are off" |
| renders nothing when the prop is `null` and nothing else is set | container empty | render the row unconditionally |
| the close button calls `onDismissAsrLoadFailure` once and does not call `onDismiss` | two spies | wire the button to the shared `onDismiss` |
| the dismiss button has the touch-target classes and an accessible name | `min-h-[44px] min-w-[44px]` and `aria-label` | n/a (style pin) |
| a 120-character model name does not force a single line | the row keeps `max-w-prose` and the text span has `break-words` | drop the wrap class |
| Layout mounts the banner for a load failure when no TTS controls show, passes `loadFailureToShow` (not `loadFailedModel`) and the dismiss callback | source pin on the gate and both props, plus one render in the style of `layout.test.tsx:7214-7229` | drop the new term from the gate; pass `loadFailedModel`; remove the callback |

- **Acceptance:** (a) `npx vitest run src/components/tts-notice-banner.test.tsx src/components/layout.test.tsx` is green; (b) every existing banner test passes unmodified; (c) `npm run typecheck` is clean; (d) the copy was run through the `castwright-voice` skill and the report quotes the final text against the four contract points.
- **Not in scope:** dismissal state (Task 4); gating on `asr.enabled`; a toast; any change to the other banner rows.

### Task 6. Inline warning on the `qa.asr.model` row

- **Touches `server/tts-sidecar/**`:** no.
- **What:** the `warning` prop on `OverrideRow`, the `asrModelLoadFailed` helper, the outlet-context read in `AdvancedView`. As "Frontend: inline warning on the settings row" above.
- **Files:** `src/components/settings/override-row.tsx` (props `:604-637`, the `describedBy` wiring `:731`, the new line above `:770`). `src/views/advanced.tsx` (helper beside `:82`; context read in the component body near `:248-254`; the prop at `:607-621`). `src/components/tts-notice-banner.tsx` (the second copy function). Tests: `src/components/settings/override-row.test.tsx`, `src/views/advanced.test.tsx`.

| Test | Asserts | Mutation |
|---|---|---|
| `OverrideRow` renders the warning line when `warning` is set | one `role="status"` element with the text and `data-testid="knob-warning-qa.asr.model"`; the input's `aria-describedby` contains its id | do not render the prop |
| `OverrideRow` renders no warning line without the prop | no such element; `aria-describedby` absent | render an empty line unconditionally |
| warning and save error together | both lines present; `aria-describedby` lists both ids; `aria-invalid` is true only because of the error | overwrite `describedBy` with the warning id alone |
| `asrModelLoadFailed` truth table | `('basee','basee')` true; `(' basee ','basee')` true; `('','base')` true; `('base','basee')` false; `('Basee','basee')` false; `('basee',null)` false | drop the trim; drop the empty-means-base rule; lower-case both sides |
| `AdvancedView` inside a router whose parent passes `ttsLifecycle.asr.loadFailedModel: 'basee'` as outlet context, config `qa.asr.model = 'basee'` | the warning shows on that row and on no other row | pass `warning` to every row; skip the context read |
| same, with `loadFailureToShow: null` (dismissed in the banner) | the warning still shows | read `loadFailureToShow` |
| same, config `qa.asr.model = 'base'` | no warning | compare against a constant |
| `AdvancedView` rendered bare (no router), and inside a router whose context is `{}` | renders, no warning | drop one optional-chain step |

- **Acceptance:** (a) `npx vitest run src/components/settings/override-row.test.tsx src/views/advanced.test.tsx` is green; (b) every existing test in both files passes unmodified, with `renderView` (`advanced.test.tsx:164-183`) unchanged; (c) `npm run typecheck` and `npm run lint` are clean; (d) `override-row.tsx` still imports nothing from `store/` or `react-router`.
- **Not in scope:** a second health poll or a health fetch from the view; a dismiss control on the warning; warnings for any other knob; validating the value at save.

### Task 7. Mock health seed and one e2e spec

- **Touches `server/tts-sidecar/**`:** no.
- **What:** `mockGetSidecarHealth` (`src/lib/api.ts:9303`) merges an optional `globalThis.__SEED_SIDECAR_HEALTH__` object over its return value, the same convention `mockGetGpuDevices` uses (`api.ts:9758-9762`). One spec, `e2e/asr-load-failure.spec.ts`, modelled on `e2e/gpu-device-badge.spec.ts:1-30`: seed `{ asrLoadFailedModel: 'basee' }` with `page.addInitScript`.
- **Files:** `src/lib/api.ts` (`:9303-9330`), a unit test for the merge in the existing mock-api test file that covers `mockGetGpuDevices`' seed (or a new `src/lib/api.sidecar-health-seed.test.ts` if none does), `e2e/asr-load-failure.spec.ts`.
- **Spec steps:** (1) on `#/books` the alert row naming `basee` is visible; (2) click its dismiss button: the row is gone, and still gone after navigating to another route and back; (3) `page.reload()`: the row is back; (4) on `#/advanced`, with the mocked config's `qa.asr.model` seeded or saved as `basee`, the row's `knob-warning-qa.asr.model` line is visible; (5) without the seed, neither is present.

| Test | Asserts | Mutation |
|---|---|---|
| the seed merges over the default mock health | seeded key present, unseeded keys unchanged | return the seed alone |
| no seed means today's object | deep-equal to the current return | merge `undefined` into a throwing spread |
| the e2e spec | steps 1 to 5 | remove the Layout gate term (step 1 fails); read `loadFailureToShow` in the view (step 4 fails after step 2) |

- **Acceptance:** (a) `npx playwright test e2e/asr-load-failure.spec.ts --project=chromium` is green and its output is pasted; (b) `npm run test:e2e` is green (no other spec's mock health changed); (c) the unit test passes under `npx vitest run src/lib`.
- **Not in scope:** a mock that simulates a failing transcribe; seeding any other mock; mobile-project baselines (the row is covered by `e2e/responsive/coverage.spec.ts` only if a later change adds a view).

### Task 8. Documentation and bookkeeping

- **Touches `server/tts-sidecar/**`:** no.
- **What and files (this task commits files only; it publishes nothing):**
  - `docs/wiki/Advanced-Settings.md:311`: extend the row for "Content-QA (Whisper) model" with the failure timing: the name is not checked at save or at sidecar start; a name that cannot be loaded is reported under the top bar and on this row after the first use (within about 30 s), and the chapter still renders without the check.
  - `docs/release-notes-next.md` (technical) and `RELEASE_NOTES.md` (brand voice): one entry each. The technical entry names the behaviour change: a `/transcribe` load failure no longer fails the chapter with a recycle-storm error.
  - `docs/testing/onbox-acceptance-register.md`: add the row in "On-box acceptance" below to Group A, with the ID taken from the group's `next-id` marker (`:76`, `A139` when this plan was written; re-read it at the time), bump the marker, update the group's count in "At a glance"; run `npm run register:build`.
  - `docs/testing/onbox-acceptance-register-live-view.html`: add the row in the same commit.
  - This plan: replace `A*NNN*` with the real ID; `docs/features/INDEX.md` entry updated.
- **Acceptance:** (a) `npm run check:onbox-register` is green; (b) `npm run check:plan-numbers` and `npm run check:register-citations` are green; (c) the wiki row names the top bar and the row warning.
- **Not in scope:** **publishing the live view.** That is the main thread's job at ship time, after `npm run check:onbox-register -- --against-published <file>`, per `docs/testing/onbox-acceptance-register-publishing.md`. Also not in scope: running the on-box acceptance; moving this plan to `archive/`.

## On-box acceptance (real sidecar, no GPU needed)

**One register row is owed, added by Task 8.**

**Group: A, chosen over D.** The register groups rows by hardware prerequisite. Group D ("multi-language TTS render + ASR", `docs/testing/onbox-acceptance-register.md:1120`) is for a session that renders non-English books and holds no rows today. This row needs none of that: it needs a box with the sidecar venv and `faster-whisper` installed and one English chapter, which is the GPU box, where the other sidecar rows that need no GPU already sit (A135).

Row text:

> ### A141 · A Whisper model that cannot load is reported once, on the top bar and on its settings row, and the chapter still renders ([#2131](https://github.com/dudarenok-maker/Castwright/issues/2131), plan [300](../features/300-asr-model-error-surfacing.md)) · **a real sidecar with `faster-whisper` installed; CPU ASR is enough; one short book**
>
> The sidecar now records a Whisper model that fails to load, answers `/transcribe` with a body the server reads as "do not retry", and the app shows one line under the top bar and a warning on the setting's row. Before this change a bad name failed the chapter with a "sidecar recycled" error and paused the queue.
>
> **Owed:**
>
> - Set "Content-QA (Whisper) model" to `basee`, turn "ASR QA enabled" on, restart the sidecar, render one chapter of *The Coalfall Commission* from the queue. The chapter must complete, the queue must not pause, and `logs/server.err.log` must show three `ASR verify failed for group` lines and the `abandoning the ASR content-QA pass` line, with no `RECYCLE STORM` line. Within about 30 s exactly one amber line appears naming `basee` and `qa.asr.model`; the pill reads "Whisper ASR failed to load"; `GET /api/diagnostics` shows the ASR row as a warning.
> - Open Advanced Configuration: the "Content-QA (Whisper) model" row shows the warning line and no other row does. Type `base` into the field and leave it: the row's warning goes, the line under the top bar stays.
> - Set it back to `basee` and render a second chapter: still one line, not one per sentence. Dismiss it: it does not come back during that chapter, including after stopping and starting the sidecar's health (pause the sidecar for one poll if practical). Reload the page: it is back.
> - Turn "ASR QA enabled" off without restarting the sidecar: the line and the row warning still show.
> - Set the model to `base`, restart the sidecar: the line and the warning are gone, and the next rendered chapter has ASR verdicts in its segments.
> - Repeat the first step with a repo-style name that does not exist (`nobody/not-a-real-whisper-model`) with the network up. Record how long each failing `/transcribe` takes and the chapter's total added time (three failures before the pass gives up). Then repeat it with the network down (an unreachable `HF_ENDPOINT` and an empty `HF_HOME`): that is a transient failure, not a bad name, so expect NO amber line, NO row warning and no failed name on `/health`; the load is retried through the recycle budget, which two recoveries can exhaust, so by reading `withRecycleRecovery` (`synthesise-chapter.ts`) expect `RECYCLE STORM` lines, a failed chapter and a paused queue; that is the code's reading, not yet observed. Record what happens and how long it takes; do not record it as a failure of this row.
>
> **Proven so far:** nothing on real hardware. By automated test with a faked Whisper library: the sidecar's record-and-report rules, the server's non-transient reading of the load-failure body, the chapter completing with a recycle handler present, the banner, the dismissal and the settings-row warning. By reading `faster-whisper` 1.2.1: a bare unknown name raises at once inside the constructor.
>
> **Setup:** the GPU box (or any box with the sidecar venv bootstrapped). No GPU use. Low effort, about 30 minutes.
>
> **Criteria:** this row. Clears when each bullet is recorded with the log lines and timings it produced. Plan [300](../features/300-asr-model-error-surfacing.md).

## Test plan

### Automated coverage

- Pytest sidecar (`server/tts-sidecar/tests/test_transcribe.py`): four Task 1 tests, eight Task 2 tests.
- Vitest server: `transcribe-client.test.ts` and the new `synthesise-chapter-asr.test.ts` cases (Task 1); `sidecar-health.test.ts`, `diagnostics.test.ts` (Task 3). The tests at `synthesise-chapter-asr.test.ts:271`, `:314`, `:452` unchanged and green.
- Vitest frontend: `use-tts-lifecycle.test.ts`, `AsrStatusBadge.test.tsx`, `layout.test.tsx` (Tasks 4 and 5), `tts-notice-banner.test.tsx` (Task 5), `override-row.test.tsx`, `advanced.test.tsx` (Task 6), the mock seed test (Task 7).
- Playwright: `e2e/asr-load-failure.spec.ts` (Task 7).
- Untested by automation: the real `faster-whisper` failure timing for a repo-style name, and the whole chain against a real sidecar. Covered by the on-box row.

### Manual acceptance walkthrough

Mock mode shows the surfaces with the Task 7 seed set from the browser console before a reload. The real chain is the on-box row.

## Out of scope

- Validating `qa.asr.model` at save or at sidecar start (ruled out on the issue).
- Any change to #2011's catch, its abandon threshold, the recycle budget or their log lines.
- A Node-side hold of the failed name across sidecar restarts (decision 1).
- Persisted dismissal (decision 2).
- A finer split inside the allow-list (a wrong name vs. damaged weights) or showing the exception text in the UI.
- A lock around the Whisper cold load.
- Surfacing `model.transcribe` failures, `whisper_import_ok: false`, or the same treatment for the speaker-embedding engine.
- A toast or a generation-stream event.
- Marking the QA report or the chapter as "speech check did not run" beyond what `qa-report` already shows.

## Self-review: assumptions

Resolved since the draft:

1. **A bad name raises inside `WhisperModel(...)`.** Yes, read in `faster-whisper` 1.2.1 (problem point 3). `requirements/base.txt` now floors the package at 1.2 (1.0.0-1.1.1 turn a missing repo into the same "Cannot find an appropriate cached snapshot folder" text as a network outage, which cannot be classified by message), so no older version is supported.
2. **The failing load cannot be cut off by a timeout before it raises.** The ASR call timeout is 600 s (`server/src/tts/synth-call-timeout.ts:11-14`), the transcribe client's dispatcher has no header or body timeout (`server/src/tts/transcribe-client.ts:58-59`), and `onRecoverRecycle` waits for readiness without restarting the sidecar (`server/src/routes/generation.ts:2401`). What is left is latency, recorded by the on-box row.
3. **`useOutletContext` outside a router** returns `null` (reported by the review from the library source; the Generate view relies on it, `src/views/generation.tsx:1615-1620`). Task 6 optional-chains every step and tests both the bare and the partial-context render.
4. **The chapter completes on a load failure.** False today; measured (problem point 6). Task 1.
5. **An e2e spec is possible** through the `__SEED_...__` convention. Task 7.

Still not verified:

6. **What the library raises for an offline box with a valid, uncached name**: `LocalEntryNotFoundError` (read in `huggingface_hub/_snapshot_download.py`), which the allow-list does not match, so it takes the transient path. How long it takes to raise is still unmeasured; the on-box row records it.
7. **What `caption-cues.ts` and `clone-ingest.ts` do with a `transient: false` transcribe error.** Not read in full. Task 1's acceptance (c) makes the implementer check and report it.
8. **Recycle frequency.** The size of the "gap after a restart" cost depends on how often the sidecar recycles mid-book, which was not measured.

Choices made here without asking, because one side is clearly cheaper and easy to change later: amber rather than rose for the banner row; a flat `asr_load_failed_model` string rather than an object with a `kind`; both copy functions living in the banner component; the settings-row warning having no dismiss control; an exact, case-sensitive comparison for the settings row; dismissal state in the hook rather than in Layout; a `warn` (not `fail`) diagnostics row.

## Ship notes

(Filled in when status flips to `stable`.)
