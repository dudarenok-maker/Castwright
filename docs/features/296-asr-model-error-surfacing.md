---
status: draft
shipped: null
owner: null
---

# Surfacing a Whisper model that cannot load (`qa.asr.model`)

> Status: draft (design only, no code yet)
> Key files: `server/tts-sidecar/main.py`, `server/src/routes/sidecar-health.ts`, `src/lib/api.ts`, `src/lib/use-tts-lifecycle.ts`, `src/components/tts-notice-banner.tsx`, `src/components/AsrStatusBadge.tsx`, `src/components/layout.tsx`
> URL surface: none (a notice row under the top bar, on every stage)
> OpenAPI ops: none. `GET /api/sidecar/health` is not an `openapi.yaml` path (it is only named in four descriptions, `openapi.yaml:4333`, `:4396`, `:6499`, `:9903`); its type is hand-written at `src/lib/api.ts:7330-7402`.
> Issue: [#2131](https://github.com/dudarenok-maker/Castwright/issues/2131). Refs #2011, #2008.

This is the design pass the issue's second comment asks for. The issue's first comment (2026-08-06) already decided **what**: keep #2011's non-fatal skip, show one operator-visible error per model name, no startup probe. This plan decides **where** it surfaces and gives the task breakdown.

## Benefit / Rationale

- **User:** a mistyped Whisper model name stops being silent. One line under the top bar names the bad value and the setting to fix. Today there is no feedback at save, at sidecar start or at render.
- **Technical:** the sidecar records the one fact only it can know (the model failed to *load*, as opposed to one transcribe failing) and reports it on the health poll the app already makes. No new endpoint, no new poll, no new event channel.
- **Architectural:** it extends an existing pattern (a sticky, real-attempt fact on `/health`, as `whisper_import_ok` and `coqui_import_ok` already are) and an existing surface (a server-reported condition row in `TtsNoticeBanner`, as `coquiExtras` already is). Nothing new is invented.

## The problem, with evidence

1. `qa.asr.model` is a free-text string knob with no `pattern` (`server/src/config/registry.ts:503-512`). Saving any value succeeds. It is `apply: 'restart-sidecar'`, and the restart is a manual button (`src/store/config-slice.ts:245-252`, `src/components/settings/restart-sidecar-banner.tsx:30`).
2. The sidecar reads it once, at engine construction: `self._model_name = os.environ.get("ASR_MODEL", "base")` (`server/tts-sidecar/main.py:9192`). Nothing validates it at start.
3. The value is first used when `_ensure_loaded` constructs `WhisperModel(self._model_name, ...)` (`main.py:9283-9287`), on the first `/transcribe`. A bad name raises there. `transcribe()` calls `_ensure_loaded` twice before it touches the model (`main.py:9339`, `:9353`), so a load failure always raises before inference (`main.py:9368`).
4. The route catches every exception, logs it, and answers a fixed body: `{"detail": "Internal error."}` with status 500 (`main.py:13234-13243`). The exception text never leaves the sidecar log, on purpose.
5. Node therefore sees only `TTS sidecar /transcribe returned 500: {"detail":"Internal error."}`, marked `transient: true` (`server/src/tts/transcribe-client.ts:131-137`). **Node cannot tell "the model cannot load" from "this one transcribe failed".** Both are the same 500.
6. Since #2011 the chapter's ASR pass catches that error, writes a `console.warn`, and carries on; after three failures in a row it gives up for the chapter (`server/src/tts/synthesise-chapter.ts:3229-3258`). The chapter completes. Nothing reaches the browser.
7. `/health` reports only `asr_loaded` and `asr_device` for ASR (`main.py:11742-11743`), forwarded as `asrLoaded` / `asrDevice` (`server/src/routes/sidecar-health.ts:536-538`). With a bad name the top-bar pill reads "Whisper ASR idle" for ever (`src/lib/use-tts-lifecycle.ts:336-341`, `src/components/AsrStatusBadge.tsx:30-36`), which looks normal.

Point 5 fixes where the state must be recorded: **in the sidecar, at the load**. Any latch placed in Node (the issue's entry points `transcribe-client.ts`, `segment-asr-qa.ts`, `synthesise-chapter.ts`) would have to guess from an opaque 500, and constraint 4 of the issue forbids guessing silently.

## Candidate channels

### A. Sidecar health field, shown as a row in the TTS notice banner (recommended)

The sidecar remembers the model name whose last load attempt failed. `/health` reports it. Node forwards it. The banner shows one row while it is set.

- For: the only layer that can tell a load failure from a transcribe failure records it. The state is true for as long as the problem is, and clears itself when a load succeeds. It survives a page reload and shows in every tab and on every device, because it is server state. It reuses the 30 s poll (`use-tts-lifecycle.ts:291`). One row per model name by construction: there is no emitter that could fire per sentence.
- Against: up to 30 s between the first failure and the row appearing. The state lives in the sidecar process, so it is empty after a sidecar restart until the next failed load (see "Accepted costs"). It widens what the banner means; but `coquiExtras` (#4961) already put a non-lifecycle, server-reported condition there (`tts-notice-banner.tsx:49-52`), so the widening has already happened.

### B. A toast through `src/store/notifications-slice.ts`

Node (or the client, on an SSE event) raises a one-shot toast on the first failure.

- For: the right size for a one-off message, and immediate.
- Against: toasts auto-dismiss and live in one tab's memory (`notifications-slice.ts:9-15`). The message is gone on reload while the misconfiguration stays, which is the owner's own objection on the issue. It needs a new server-to-client event, a Node-side latch, and a way to tell the failure classes apart that Node does not have (point 5). A render started from one device would not show the error on another.

### C. A new generation SSE event plus a line on the Generate view

`synthesiseChapter` reports "ASR unavailable" up through the generation stream; the Generate row shows it.

- For: lands exactly where the user is watching the render.
- Against: only visible on the Generate view of that book, only while the stream is live. Captions and clone ingest also call `/transcribe` (`server/src/export/caption-cues.ts:166`, `server/src/tts/clone-ingest.ts:62`) and would not be covered. It adds a wire event and a `Chapter` field for a condition that is not about a chapter. Same Node-cannot-classify problem as B.

### D. Inline warning on the `qa.asr.model` row in Advanced Configuration

Considered as an *addition* to A, not a replacement: nobody is on that view during a render. Left out of this plan (see "Owner decisions" 3).

## Recommended design (A): exact contract

An unloadable `qa.asr.model` is **engine state**, not an event. It is recorded where it is known, reported on the existing poll, and shown as one row for as long as it is true.

### Sidecar (`server/tts-sidecar/main.py`)

- New attribute on `WhisperEngine`, set in `__init__`: `self._load_failed_model: Optional[str] = None`.
- In `_ensure_loaded`, the `WhisperModel(...)` construction (`:9283-9287`) is wrapped: on any `Exception` set `self._load_failed_model = self._model_name` and re-raise the same exception unchanged. On success, set `self._load_failed_model = None` next to the existing `self._device = dev` (`:9289`).
- Only the model construction is wrapped. **Not** the `faster_whisper` import (`:9250-9268`; a missing package is already reported by `whisper_import_ok`), and **not** `model.transcribe` (`:9368`). This is how the design meets constraint 4: a failure during inference never sets the field.
- `_drop_model_locked` / `unload` / idle-evict do not touch the field.
- `/health` gains one key beside `asr_loaded` (`:11742`): `"asr_load_failed_model": ASR._load_failed_model` (a string, or `null`). The value is the operator's own configured name. **No exception text is added to `/health`**, matching the rule at `main.py:11758-11761`. The `/transcribe` 500 body is unchanged.

State rules:

| Event | `_load_failed_model` |
|---|---|
| Process start | `None` |
| `WhisperModel(...)` raises | the model name |
| `WhisperModel(...)` raises again (every later segment) | unchanged, same name |
| `WhisperModel(...)` succeeds later (e.g. the network came back) | `None` |
| `model.transcribe` raises | unchanged |
| unload / idle-evict | unchanged |
| sidecar restart (which is how a changed `qa.asr.model` takes effect) | `None` |

### Server (`server/src/routes/sidecar-health.ts`)

- `SidecarHealthBody` (near `:159`) gains `asr_load_failed_model?: string | null`.
- `SidecarHealthResult` (near `:421`) gains `asrLoadFailedModel?: string | null`.
- `probeSidecarHealth` (near `:538`) forwards it: a non-empty string passes through, anything else (absent on an older sidecar, wrong type, empty) becomes `null`.
- Nothing else in Node changes. `synthesise-chapter.ts`, `transcribe-client.ts` and `segment-asr-qa.ts` are **not touched**: #2011's catch, its three-in-a-row abandon and its log lines stay byte-identical.

### Frontend

- `SidecarHealth` (`src/lib/api.ts`, beside `asrDevice` at `:7394`) gains `asrLoadFailedModel?: string | null`. The mock health (`api.ts:9303`) is left alone; absent means `null`.
- `useTtsLifecycle` (`src/lib/use-tts-lifecycle.ts:459-463`): the `asr` object gains `loadFailedModel: sidecarHealth?.asrLoadFailedModel ?? null`. No new state, no new poll.
- `TtsNoticeBanner` gains a prop `asrLoadFailedModel: string | null` and one amber `role="alert"` row, styled like the `tripNotice` row. The copy lives in this component as one exported function, `asrLoadFailureText(model)`, so tests and any later surface share it.
- **Dismissal:** a close button hides the row for the model name that was dismissed, held in component state (same shape as `dismissedExtras`, `tts-notice-banner.tsx:109`, `:119-124`). It is not persisted: a reload shows the row again while the sidecar still reports the failure. A different model name shows the row again at once. This is the "once per model name" rule on the client.
- `layout.tsx:2478`: the banner's mount gate becomes `showTtsControls || coquiExtras || asr.loadFailedModel`, and the new prop is passed.
- `AsrStatusBadge` gains a `loadFailed` boolean. When true (and the sidecar is reachable) the pill reads "Whisper ASR failed to load" in the rose tone, instead of "Whisper ASR idle". Without this the pill and the banner would contradict each other.

Draft copy (must pass the `castwright-voice` check at implementation; the wording is not part of the contract, the two named facts are):

> Speech checks are off: the Whisper model "basee" could not be loaded. Check "Content-QA (Whisper) model" (`qa.asr.model`) in Advanced Configuration, then restart the voice engine. Chapters still render, without the transcript check.

The row must name (1) the offending value and (2) the setting, by label and key.

### How this meets the issue's five constraints

1. **Once per model name, not per segment.** The surface is a state row, not an emitted event, so a thousand failing segments keep one field at one value and one row on screen. A dismissed name stays dismissed across polls.
2. **Resets when `qa.asr.model` changes.** The field always names the model the *running* sidecar is using. A changed setting takes effect at the sidecar restart, and the new process starts with the field empty. See "Owner decisions" 1 for the one place this reading differs from the issue's literal wording.
3. **#2011 unchanged.** No file on the render path is edited.
4. **Unresolvable vs. one failed transcribe.** Decided by *where* the exception is raised (model construction vs. inference), not by parsing its text. This is reliable for that split. It is deliberately conservative inside the load case: a typo, a valid model that cannot be downloaded because the box is offline, and an out-of-memory load all set the field. All three recur for every segment until fixed, which is the issue's own test for "deserves the error", and the field clears itself as soon as a load succeeds. The copy says "could not be loaded", not "is misspelt", because the sidecar cannot tell those apart (the issue's first comment makes the same point about typo vs. not-yet-cached).
5. **Names the value and the setting.** In the row copy.

### Accepted costs

- **Up to 30 s delay** before the row appears (the poll interval).
- **Gap after a sidecar restart.** A memory recycle restarts the sidecar mid-book. The new process reports no failure until its first failed load, so the row can disappear for the length of one chapter's synthesis and come back. It is the same row with the same text; a dismissed name stays dismissed. Holding the last value in Node would close the gap but needs a second latch and a reset rule of its own (see "Owner decisions" 1).
- **A row can outlive its relevance** if the operator turns ASR QA off without restarting the sidecar. It is dismissible, and the next restart clears it.

## Architectural impact

- **New seams:** one sidecar attribute, one `/health` key, one forwarded field, one banner prop, one badge prop. No env var, no registry knob, no endpoint, no slice.
- **Invariants preserved:** #2011's non-fatal contract; the "one poll per tick" rule in `use-tts-lifecycle.ts:14`; no raw exception text on `/health` or in a `/transcribe` body; the cast/book lock rules are not involved (no workspace write).
- **Migration:** none. No stored data changes shape. An older sidecar omits the key and Node reads `null`.
- **Reversibility:** revert the PR. Nothing persists.

## Invariants to preserve

1. A `verify()` failure in the ASR pass returns `null` and the chapter completes: `server/src/tts/synthesise-chapter.ts:3232-3258`. Pinned by `server/src/tts/synthesise-chapter-asr.test.ts:314` (#2011) and `:452` (F3). Both must stay green **unmodified**.
2. `/transcribe` answers a fixed body on failure: `server/tts-sidecar/main.py:13243`.
3. `/health` carries no exception text: `main.py:11758-11761`.
4. `_ensure_loaded` re-raises non-`ImportError` import failures unchanged: `main.py:9262-9263`.
5. `asrEnabled` comes from Node's config, not the sidecar body: `server/src/routes/sidecar-health.ts:536`.
6. The banner renders nothing when it has nothing to show: `src/components/tts-notice-banner.tsx:129-131`.

## Task breakdown

Each task is one commit. All four code tasks and the docs task ship in **one PR** (`fix(sidecar,server,frontend): ...`, `Closes #2131`), review depth `high` (multi-scope). Branch: `fix/sidecar-2131-asr-model-load-error`. Tasks 1 to 4 are ordered by data flow and each is green on its own.

### Task 1. Sidecar records the failed load and reports it on `/health`

Files: `server/tts-sidecar/main.py` (`WhisperEngine.__init__`, `_ensure_loaded`, the `/health` dict), `server/tts-sidecar/tests/test_transcribe.py`.

Tests (new, in `test_transcribe.py`, using the existing `fake_whisper_module` / `asr_client` fixtures at `:101`, `:579`):

| Test | Asserts | Mutation that must turn it red |
|---|---|---|
| `test_load_failure_records_the_model_name_and_still_raises` | a fake `WhisperModel` whose constructor raises: `transcribe()` raises the same exception; `_load_failed_model == "basee"` | delete the assignment in the `except` |
| `test_health_reports_asr_load_failed_model` | `/health` is `null` before; after a failing `POST /transcribe` (still 500, body still `{"detail": "Internal error."}`) it is `"basee"`; five more failing calls leave it `"basee"` | drop the key from the `/health` dict |
| `test_successful_load_clears_the_load_failure` | constructor fails once then succeeds: field goes `"basee"` then `None` | delete the reset on success |
| `test_inference_failure_does_not_record_a_load_failure` | constructor succeeds, `model.transcribe` raises: field stays `None` | widen the `try` to cover the whole of `transcribe()` |
| `test_missing_faster_whisper_does_not_record_a_load_failure` | import fails (pattern at `:313`): field stays `None`, `whisper_import_ok` is `False` | move the `try` up to cover the import |
| `test_health_load_failure_carries_no_exception_text` | the exception message contains a marker string; the `/health` body does not | report `str(e)` instead of the name |

Acceptance: the six tests pass; every existing test in `test_transcribe.py` passes unmodified; each mutation above was applied by hand and reverted, and the commit message names them.

### Task 2. Node forwards the field

Files: `server/src/routes/sidecar-health.ts`, `server/src/routes/sidecar-health.test.ts` (beside the existing ASR cases at `:170`, `:190`).

| Test | Asserts | Mutation |
|---|---|---|
| forwards `asr_load_failed_model` as `asrLoadFailedModel` | body `"basee"` gives `asrLoadFailedModel: 'basee'` | hard-code `null` in the normaliser |
| normalises absent / non-string / empty to `null` | three bodies, all `null` | replace the type check with `body.asr_load_failed_model ?? null` (the number case goes red) |

Acceptance: both pass; `synthesise-chapter.ts`, `transcribe-client.ts`, `segment-asr-qa.ts` have an empty diff.

### Task 3. Banner row with per-model dismissal

Files: `src/components/tts-notice-banner.tsx`, `src/components/tts-notice-banner.test.tsx`.

| Test | Asserts | Mutation |
|---|---|---|
| renders one alert row naming the model and `qa.asr.model` | exactly one element with the text; contains `basee`, `qa.asr.model` and the setting label | remove the model from the copy |
| renders nothing when the prop is `null` and nothing else is set | container empty | render the row unconditionally |
| **re-rendering with the same model ten times shows one row; after Dismiss, ten more re-renders show none** | the once-per-model rule | make dismissal a bare boolean reset on every prop change, or remove the dismissed-name comparison |
| a different model after a dismissal shows the row again | `basee` dismissed, `basse` shown | key the dismissal on "any failure" instead of the name |
| the dismiss button has a ≥44 px touch target and an accessible name | class and `aria-label` | n/a (style pin) |

Acceptance: the tests pass; the third test is the one the issue asks for ("fails if the once-only latch is removed").

### Task 4. Wire it: type, hook, layout gate, status pill

Files: `src/lib/api.ts` (type only), `src/lib/use-tts-lifecycle.ts`, `src/components/layout.tsx`, `src/components/AsrStatusBadge.tsx`, and their tests (`use-tts-lifecycle.test.ts*` beside `:116`, `layout.test.tsx` beside `:7194`, a new `AsrStatusBadge.test.tsx` if none exists).

| Test | Asserts | Mutation |
|---|---|---|
| hook exposes `asr.loadFailedModel` from health | `'basee'` in, `'basee'` out; absent gives `null` | return `null` unconditionally |
| layout mounts the banner for a load failure with no TTS controls shown | same style as the `coquiExtras` case at `layout.test.tsx:7194-7214` | drop the new term from the mount gate |
| layout passes the prop | prop text present | remove the prop |
| pill reads "Whisper ASR failed to load" when `loadFailed`, "idle" otherwise | label and tone | ignore the prop |

Acceptance: tests pass; `npm run typecheck` clean; at 390 px width the row wraps and does not scroll the page sideways (checked by hand or in the component test with a long model name such as a 120-character repo id).

### Task 5. Documentation and bookkeeping (same PR)

- `docs/wiki/Advanced-Settings.md:311`: extend the row for "Content-QA (Whisper) model" with the failure timing: the name is not checked at save or at sidecar start; a name that cannot be loaded is reported under the top bar after the first chapter's speech check tries to use it (within about 30 s), and the chapter still renders without the check.
- `docs/release-notes-next.md` (technical) and `RELEASE_NOTES.md` (brand voice): one entry each.
- `docs/testing/onbox-acceptance-register.md`: add the row below, bump the group's `next-id`, update the glance count; run `npm run register:build` and `npm run check:onbox-register`; update and publish the live view per `docs/testing/onbox-acceptance-register-publishing.md`.
- This plan: `status: active`, fill Ship notes; `docs/features/INDEX.md` entry updated.

No e2e spec is planned. The e2e harness runs in mock mode, where sidecar health is an in-process stub (`src/lib/api.ts:9303`) with no per-test override, and the behaviour does not cross a router or redux seam (one hook field into one presentational row). The layout wiring is pinned by the Task 4 layout test instead. See "Unverified assumptions" 6.

## On-box acceptance (real sidecar, no GPU needed)

Unit tests fake `faster_whisper`, so they cannot prove what the real library does with a bad name. Register row text (Group A; take the ID from the group's `next-id` marker when the row is added):

> ### A*NNN* · An unloadable `qa.asr.model` is reported once, and the chapter still renders ([#2131](https://github.com/dudarenok-maker/Castwright/issues/2131), plan [296](../features/296-asr-model-error-surfacing.md)) · **a real sidecar with `faster-whisper` installed; CPU ASR is enough; one short book**
>
> The sidecar now records a Whisper model that fails to load and the app shows one line under the top bar. The unit tests fake the Whisper library, so they do not prove that a real bad name raises at load, raises quickly, and is caught where the code expects.
>
> **Owed:**
>
> - Set "Content-QA (Whisper) model" to `basee`, turn "ASR QA enabled" on, restart the sidecar, render one chapter of *The Coalfall Commission*. The chapter must complete. Within about 30 s of the speech check starting, exactly one amber line appears naming `basee` and `qa.asr.model`, and the pill reads "Whisper ASR failed to load". Record how long the failing `/transcribe` took.
> - Leave it and render a second chapter: still one line, not one per sentence. Dismiss it: it does not come back during that chapter. Reload the page: it is back.
> - Set the model back to `base`, restart the sidecar: the line is gone, and the next rendered chapter has ASR verdicts in its segments.
> - Repeat the first step with a repo-style name that does not exist (`nobody/not-a-real-whisper-model`). Record whether the failing call returns before the ASR verify timeout or is cut off by it. If it is cut off, the line never appears for this shape and a follow-up is owed (see plan 296, "Unverified assumptions" 2).
>
> **Setup:** any box with the sidecar venv bootstrapped. No GPU. Low effort, about 20 minutes.
>
> **Criteria:** this row; plan 296.

## Test plan

### Automated coverage

- Pytest sidecar (`server/tts-sidecar/tests/test_transcribe.py`): the six Task 1 tests.
- Vitest server (`server/src/routes/sidecar-health.test.ts`): the two Task 2 tests. `server/src/tts/synthesise-chapter-asr.test.ts:314` and `:452` unchanged and green (#2011 contract).
- Vitest frontend: `tts-notice-banner.test.tsx` (Task 3), `use-tts-lifecycle` / `layout` / `AsrStatusBadge` tests (Task 4).
- Untested by automation: the real `faster-whisper` failure shape and timing. Covered by the on-box row.

### Manual acceptance walkthrough

Mock mode cannot show this (mock health has no failure). Use the real backend, per the on-box row above.

## Out of scope

- Validating `qa.asr.model` at save or at sidecar start (ruled out on the issue).
- Any change to #2011's catch, its abandon threshold or its log lines.
- Classifying the load failure (typo vs. offline vs. out of memory) or showing the exception text in the UI.
- An inline warning on the Advanced Configuration row (Owner decision 3).
- Surfacing `model.transcribe` failures, `whisper_import_ok: false`, or the same treatment for the speaker-embedding engine.
- A toast or a generation-stream event.
- Marking the QA report or the chapter as "speech check did not run" beyond what `qa-report` already shows.

## Self-review: unverified assumptions

Not verifiable from the code in this repo (the worktree has no sidecar venv, and the brief limits reads to the worktree):

1. **A bad name raises inside `WhisperModel(...)`, not later.** The code's own docstring says the constructor resolves and downloads the weights (`main.py:9333-9335`), but the `faster-whisper` source was not read. If resolution were lazy, the field would never be set. Checked by on-box step 1.
2. **The failing load returns quickly.** For a repo-style name the library may wait on the network. The ASR call is wrapped in `withCallTimeout('asr-verify', ...)` inside `withRecycleRecovery` (`synthesise-chapter.ts:3186-3201`); if the load is still running when that timeout fires, recovery may restart the sidecar before the exception is ever raised, and the field is lost. A bare name such as `basee` is expected to fail at once without the network (from memory of the library, not verified). Checked by on-box steps 1 and 4. If step 4 fails, the follow-up is a sidecar-side decision (a timeout on the load, or recording the attempt before it starts) and needs its own design note.
3. **What the library raises for an offline box with a valid, uncached name.** Assumed to raise at construction like a typo. The design does not depend on telling them apart.
4. **`buildSidecarEnv` passes the resolved `qa.asr.model` as `ASR_MODEL` on every spawn.** Stated in `transcribe-client.ts:78-82` and `spawn-sidecar.ts:150`; the function body was not read line by line. The design names the sidecar's own value, so a mismatch would still show a true message.
5. **Recycle frequency.** The size of the "gap after a restart" cost depends on how often the sidecar recycles mid-book, which was not measured.
6. **No e2e hook for mock health.** Based on reading `mockGetSidecarHealth` (`api.ts:9303-9330`) and a filename search of `e2e/`; a full search for an existing override mechanism was not done. If one exists, add an e2e case to Task 4.
7. **The Advanced Configuration view shows the knob's key as well as its label.** The copy names both, so it holds either way.

Places where two outcomes are defensible are listed as owner decisions below. Choices made here without asking, because one side is clearly cheaper and easy to change later: amber rather than rose for the row; a flat `asr_load_failed_model` string rather than an object with a `kind`; the copy function living in the banner component.

## Owner decisions still owed

1. **Is "the latch resets when the setting changes" satisfied by "the state belongs to the running sidecar and is empty after the restart that applies the change"?**
   - (a) Yes, sidecar-only state (this plan). After saving a fix but before restarting, the row still names the old value, which is still what the sidecar is using. The row can vanish for a chapter after a mid-book recycle.
   - (b) Add a Node-side hold: Node remembers the last reported name across sidecar restarts and clears it when the saved `qa.asr.model` changes or a load succeeds. Closes the recycle gap and resets at save time, but the row then disappears at save even though the sidecar has not restarted, and comes back if it fails again.
   - Recommendation: (a).
2. **Should the row be dismissible?**
   - (a) Dismissible for this page load, back on reload while the failure stands (this plan; same as the Coqui extras "failed" line).
   - (b) Not dismissible while the sidecar reports the failure.
   - (c) Dismissal persisted per model name in `localStorage`.
   - Recommendation: (a).
3. **Also show it on the `qa.asr.model` row in Advanced Configuration?**
   - (a) No; the banner already shows on that view (this plan).
   - (b) Yes, a small inline warning under the field when its effective value equals the failed name. One more task; needs the settings row to read sidecar health.
   - Recommendation: (a), file (b) only if the banner proves easy to miss.
4. **Show the row when ASR QA is switched off?** The failure can also come from caption export or clone ingest.
   - (a) Show whenever the sidecar reports it (this plan).
   - (b) Show only when `asrEnabled` is true.
   - Recommendation: (a).

## Ship notes

(Filled in when status flips to `stable`.)
