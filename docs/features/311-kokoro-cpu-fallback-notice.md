---
status: active
shipped: null
owner: null
---

# Kokoro falls back to the CPU, and says so (#6170)

> Status: active (implemented; on-box acceptance owed)
> Key files: `server/tts-sidecar/scripts/install-ort.mjs`, `server/tts-sidecar/scripts/bootstrap-venv.mjs`, `server/src/tts/ort-restore.ts`, `server/src/upgrade/apply.ts`, `server/src/tts/kokoro-cpu-reason.ts` (new), `server/src/tts/kokoro-install-bootstrap.ts`, `src/components/kokoro-cpu-banner.tsx` (new), `src/components/venv-bootstrap.tsx`, `src/components/kokoro-install.tsx`
> URL surface: first-run setup (Voice), Admin → Model Manager, one banner on every page
> OpenAPI ops: `GET /api/setup/models-status` and `GET /api/info` (one new field each)

## The problem

On an NVIDIA machine Castwright replaces plain `onnxruntime` with `onnxruntime-gpu`. Only Kokoro uses it. When that step fails, the install fails: `bootstrap-venv.mjs` exits before it writes `.venv-stamp.json`, although torch and Qwen work. The four engine installers and the in-app update fail on the same step.

On Linux on ARM (DGX Spark) it fails every time: `onnxruntime-gpu>=1.26,<1.27` has no `aarch64` wheel for Python 3.12.

## The owner's rule (2026-12-26)

If the GPU build of ONNX Runtime does not work, Kokoro switches to the CPU. The install must not fail because of it, and the switch must not be silent.

The rule covers every cause (no build, a failed download, a full disk), on every NVIDIA machine, not only ARM.

## Benefit / Rationale

- **User:** setup finishes on machines without a GPU build, Qwen and Coqui keep the graphics card, and the app says that Kokoro is on the CPU, why, and how to try again.
- **Technical:** a failed swap never removes an ONNX Runtime that still loads.
- **Architectural:** "does Kokoro have its GPU support" is read from the installed files. No note file can go stale.

## Design

1. **After a failed swap, ask whether ONNX Runtime still loads.** Run `ORT_LOAD_CHECK` with the runtime's own Python: import `InferenceSession`, and compare the library's version with the package's.
   - It loads: done, no pip. This is the usual case. A first step that fails on the network leaves the plain build. A failed NVIDIA library step leaves the GPU wheel, which runs on the CPU without those libraries.
   - It does not load (the plain build was uninstalled and the GPU wheel did not come back): install plain `onnxruntime`, then ask again.
   - Nothing is ever uninstalled on this path. This replaces the old repair, which downloaded the GPU wheel again.
   - Plain `import onnxruntime` is not a valid check. A gutted package folder without `__init__.py` still imports, as an empty namespace package. The version comparison catches a write that was cut short, with one build's library under the other build's Python module.
   - It loads and `ortSwapComplete` is true (only the marker write failed, or the libraries were there already): this is a success, not a fallback. Log the failure. `ensureOrtMarker` writes the marker at the next start.
2. **Only "nothing loads" is fatal.** Then the install fails as it does today, with the original error.
3. **The profile stays `nvidia`** and the stamp is written. `.accelerator-fallback.json` is not used: it means "the whole runtime fell back" and blocks a card rebuild.
4. **One definition of "the GPU support is complete"**, `ortSwapComplete`: the GPU build owns the files, no real plain `onnxruntime` dist-info is left, the GPU package's version is readable, and there is a dist-info for every package that `extraRuntimeSteps` installs (derived from that list, not typed again). `restoreOrtRuntime` uses it to decide whether there is work, and the notice uses it to decide whether to speak. They cannot disagree. It also catches a GPU wheel without its NVIDIA libraries, which today's restore calls `already-in-place` for ever.
5. **One reader on the server** returns `'no-build'`, `'not-installed'` or `null`. It is null while Kokoro's voice files are not installed. The browser never works it out. When the running voice engine reports `cudaVerified: true`, that wins and the answer is null. It is also null while that engine reports the Kokoro package missing (`kokoro_package_installed: false`) or failing to import (`kokoro_import_ok: false`); a real import that worked outranks the first.
6. **Four places say it:** the installer's output, a banner on every page, the runtime card, and the Kokoro card. The banner covers the in-app update, after which nobody has a reason to open the Model Manager.
7. **Try the GPU again** is a button on the Kokoro card, for `'not-installed'` only. It runs the existing Kokoro install job, which already runs the swap with the voice engine stopped.

### A GPU build that installs but does not start

This is already told: `DevicePanel` shows "GPU acceleration was configured for Kokoro, but it's running on CPU instead" when the voice engine reports `cudaVerified: false`. It stays as it is. It would also show after a fallback, next to the new sentence, so it is hidden while `kokoroCpuReason` is set.

### What this does not solve

- **Machines that #6170 already left half-installed.** They have no `.venv-stamp.json`, so the app cannot tell what they were built for and shows no notice. The updater in v1.16 to v1.18 classifies them as `needs-reinstall` and refuses ("A fresh reinstall is required") before any pip step, and v1.18.0 has no Rebuild button. So the way out is to install 1.19.0 from the download first, then press **Rebuild the runtime** in the Model Manager. The release notes say so.
- **The in-app update to v1.19.0.** The old release's own `apply.ts` runs the pip steps, and #1228 and #6319, both planned for v1.19.0, change the NVIDIA requirements.
  - Everyone who updates an NVIDIA machine to v1.19.0 from inside the app runs the old release's package steps. If the ONNX Runtime step fails there, the update stops, the old version keeps running, and the person can start the update again.
  - From v1.19.0 on, an update goes on with Kokoro on the CPU.
- **Kokoro on the GPU on ARM.** `onnxruntime-gpu` 1.29 and later have `aarch64` wheels for Python 3.12, but they are built for CUDA 13, and Castwright ships CUDA 12.8. That is #6319, also planned for v1.19.0. It starts when this has merged, and changes `kokoroCpuReason`'s platform rule.

## Global constraints

1. The functions an older release loads from this one keep their names, arguments and return shapes: `planOrtSwap`, `ortRepairSteps`, `applyOrtMarkerDelete`, `applyOrtMarkerWrite` (`server/src/upgrade/candidate-planner.ts`). Do not add an `action`. New exports are fine. `ortRepairSteps` stays exported, with a comment that only older releases call it.
2. `install-ort.mjs` imports only `node:` builtins and files under `server/tts-sidecar/scripts` and `scripts/lib`.
3. `apply.ts` does not import the planner modules (`apply.no-static-planner.guard.test.ts`). It takes the fallback from `ort-restore.ts`. That is deliberate: the fallback names plain `onnxruntime` only and carries no version from the release. The guard's header names this exception.
4. A successful swap behaves as before: same pip calls, same order, marker written last.
5. Profiles other than `nvidia` behave as before.
6. No raw pip output or path in a message a paired device can read. The server log gets the detail.
7. No hex colours, no new dependency. Touch targets as in CLAUDE.md.
8. Tests never run a real pip, Python or other process. The load check is injected everywhere.
9. No new import cycle, and `server/madge-cycles-allowlist.json` does not change.

## Names used by several tasks

```js
// server/tts-sidecar/scripts/install-ort.mjs (task 1)
export const ORT_LOAD_CHECK = [
  '-c',
  'import onnxruntime as o; o.InferenceSession; assert o.get_version_string() == o.__version__',
];
export const ORT_CPU_STEP = ['install', '--force-reinstall', '--no-deps', 'onnxruntime'];

/** Sync. True when ONNX Runtime loads, installing the plain build first if it does not. Never throws. */
export function fallBackToCpuOrt({ runPip, ortLoads }) // runPip(args) => boolean, ortLoads() => boolean

/** See Design 4. False for a missing or unreadable venv. */
export function ortSwapComplete(venvDir, ortPackage) // boolean

/** null when the profile wants no swap, on darwin, when ortSwapComplete, or when detectOrtOwner is 'none'.
 *  Otherwise 'no-build' when arch is not 'x64', else 'not-installed'. Never throws. */
export function kokoroCpuReason({ venvDir, profile, platform, arch }) // 'no-build' | 'not-installed' | null
```

```ts
// server/src/tts/ort-restore.ts (task 2)
export type OrtRestoreOutcome = 'not-needed' | 'already-in-place' | 'swapped' | 'cpu-fallback';
export function fallBackToCpuOrtAsync(deps: {
  runPip: (args: readonly string[]) => Promise<void>;
  ortLoads: () => Promise<boolean>;
  log?: (msg: string) => void;
}): Promise<boolean>; // never rejects

// server/src/tts/kokoro-cpu-reason.ts (task 4)
export type KokoroCpuReason = 'no-build' | 'not-installed';
export function readKokoroCpuReason(repoRoot: string): KokoroCpuReason | null;
```

The API field is `kokoroCpuReason: 'no-build' | 'not-installed' | null`, on `runtime` in models-status and at the top level of `/api/info`. The Kokoro job gets `ortOutcome: OrtRestoreOutcome | null`.

## Task 1 — Setup finishes on the CPU

**Files:** `install-ort.mjs`, `bootstrap-venv.mjs`; tests `server/src/tts/install-ort-helpers.test.ts`, `server/src/tts/bootstrap-venv-helpers.test.ts`.

- Add the exports above. Beside `ONNXRUNTIME_GPU_CONSTRAINT`, say that a bump must check which platforms have a wheel and then update `kokoroCpuReason` (#6319).
- `installForProfile` gets a last parameter `ortLoads`, by default the load check with `venvPy`, which refuses to run under vitest as the default `runPip` does. When a swap step or the marker write fails on the `nvidia` path: delete the marker, log which step failed (keep the two existing labels), call the fallback. True and `ortSwapComplete`: return `profile` without the CPU sentence. True otherwise: log `Kokoro will run on the CPU, which is slower: its GPU support could not be installed. The other voice engines still use the graphics card.`, write no marker, return `profile`. False: throw the error it throws today. `main()` takes an injectable `ortLoads` too.
- `runOrtSwapSteps` (the hand-run command): the fallback replaces the repair loop. It still returns the failing step's exit code, because the person asked for the GPU build. It prints whether Kokoro can run on the CPU.
- Correct the comments that become false: "A swap failure is fatal here" in `bootstrap-venv.mjs`, and the repair text around `planOrtSwap`, `ortRepairSteps` and `runOrtSwapSteps`.

**Tests:** step 1 fails and it loads: no further pip call, `nvidia` returned, no marker. Step 3 fails and it does not load: exactly one more pip call, `ORT_CPU_STEP`, then `nvidia`. The NVIDIA library step fails and it loads: no further pip call. The marker write throws on a complete GPU runtime: `nvidia`, and the CPU sentence is not logged. The CPU step fails, or it still does not load: throws the original error. `main()` writes the stamp with `profile: 'nvidia'` after a fallback. No path calls `pip uninstall` after the failing step. `ortSwapComplete` and `kokoroCpuReason` on fake venvs: complete; plain; GPU files with a real plain dist-info; GPU without each one of the four NVIDIA packages; gutted; empty; missing; `linux/arm64`, `win32/arm64`, `linux/x64`, `win32/x64`, `darwin`; the `cpu`, `amd` and `apple` profiles.

**Existing tests that change to the new rule:** `bootstrap-venv-helpers.test.ts` ("a failed swap is fatal", around lines 88 to 118; the case around 210 to 216 fails every `--force-reinstall`, so it must also say that nothing loads), `install-ort-helpers.test.ts` (the repair loop, around 149 to 215).

## Task 2 — Engine installs

**Files:** `ort-restore.ts`, the four `*-install-bootstrap.ts`; their tests.

- `restoreOrtRuntime` takes `ortLoads` in its deps. `already-in-place` now asks `ortSwapComplete`. When a step or the marker write fails: delete the marker, log the error, call `fallBackToCpuOrtAsync`. True and `ortSwapComplete`: return `'swapped'`. True otherwise: return `'cpu-fallback'`. False: rethrow the original error.
- The four installers pass the load check through their own `spawnFn`. With `'cpu-fallback'` a job that succeeded ends `installed`. When the installer itself failed and the outcome is `'cpu-fallback'`, "The GPU ONNX runtime was checked and is intact." is false; say "Kokoro will run on the CPU, because its GPU support could not be installed." instead. Keep the rest of the message. (A Kokoro GPU retry leaves that sentence out, see Task 5.)
- When the restore itself fails, nothing loads now. The sentences "Kokoro may run on the CPU until it is repaired" (Kokoro, Qwen) and "The CPU Coqui/Whisper may run until it is repaired" (Coqui, Whisper) are then false, in two places in each of the four files. Say "Kokoro cannot load until it is repaired" instead.
- Correct the header comment of `ort-restore.ts`.

**Tests:** for each installer, success + `'cpu-fallback'` ends `installed`, and installer failure + `'cpu-fallback'` has the new sentence and not "is intact". `restoreOrtRuntime`: a failure at step 1 and at step 3; the original error when nothing loads; a marker write that throws on a complete runtime returns `'swapped'`; a GPU wheel without cuDNN runs the swap; a failed restore says "cannot load" in all four installers; a later run that succeeds returns `'swapped'` and writes the marker.

**Existing tests that change:** `ort-restore.test.ts` (around 106 to 177, and 61 to 72, whose fake GPU runtime needs the four NVIDIA dist-infos), and in the four `*-install-bootstrap.test.ts` files "a failing pip step surfaces its stderr" and the "is intact" cases. A failing pip step whose load check also fails still surfaces its error.

## Task 3 — The in-app update

**Files:** `apply.ts`, `apply.no-static-planner.guard.test.ts` (header comment only); tests `apply-ort-marker.test.ts`, `apply.candidate-planner.test.ts`.

- `pipInstall`: when a swap step or the marker write fails, delete the marker, call `fallBackToCpuOrtAsync` with `opts.log`, and go on when it returns true. No marker is written. False: throw the original error. The load check runs through `runFn`, and `ApplyStepDeps` can inject it.
- `candidate-planner.ts` does not change.

**Tests:** resolves after a fallback at step 1 and at step 3, and the requirements hash is then recorded; rejects with the original error when nothing loads; no `ortRepairSteps` call. The cases around `apply-ort-marker.test.ts` 98 to 153 and the candidate-planner case around 293 change to the new rule.

## Task 4 — The server says it

**Files:** `kokoro-cpu-reason.ts` (new), `server/src/routes/models-status.ts`, `server/src/tts/models-status.ts`, `server/src/routes/info.ts`, `openapi.yaml`, `src/lib/api-types.ts` (generated), `src/lib/types.ts`, the two mocks in `src/lib/api.ts`; tests and the fixtures typecheck names.

- `readKokoroCpuReason(repoRoot)` is null unless `runtimeState(repoRoot) === 'complete'`, null when `detectKokoroInstalledOnDisk(repoRoot)` is false, null when `kokoroKnownBroken` says so for what the caller passes from `/health` (`{ importOk, packageInstalled }`), and null when the `tts.kokoro.device` setting is `cpu`, because then the person chose it. Otherwise it is `kokoroCpuReason` with `resolveVenvRuntimeProfile(venvDir)` and this process's platform and arch. Files only: both routes are polled.
- Both routes add the field themselves, and send null while `getRunningVenvBootstrapJob()` is not null: while the runtime is being built or updated the plain build is in place for a few minutes. They also send null when their own `/health` reading says `cudaVerified: true` (no second probe), and pass that reading's Kokoro package fields to the reader. Those fields do not see a broken ONNX Runtime before the voice engine has tried to load Kokoro: the package is still found, and `kokoro_import_ok` is still null. An ONNX Runtime that cannot be imported at all gives null through `none`; one whose write was cut short, with its files still in place, reads `not-installed` until that first load. The in-app update runs pip outside such a job, so the notice can show for a moment there. That is accepted. `runtime-rebuild.ts` does not change, and the reader does not import it: that would be a cycle.
- `openapi.yaml`: required and nullable on `runtime`; listed next to `repairEpoch` on `/api/info`.

**Tests:** the reader for each null case and both reasons, on a fake venv, including `ACCELERATOR` set against the stamp; both routes return it, null during a runtime job, and null when `cudaVerified` is true.

## Task 5 — Try the GPU again, on the server

**Files:** `kokoro-install-bootstrap.ts`, its test.

- `KokoroInstallBootstrap` gets `kokoroCpuReasonFn` (default: the reader). `run()` does not stop at "Already installed." when it returns `'not-installed'`.
- The job carries `ortOutcome`, null until the restore has run. A retry that ends `'cpu-fallback'` again ends `installed`: Kokoro works. The card says that the GPU support did not come (task 7). A retry can still be refused or fail; `recheck()` never promotes a retry, because its weight files were there before it started.
- The job carries `gpuRetry`: the voice files were installed and the reader said `not-installed` when it started, whether or not the voice engine answered.
- A `gpuRetry` job that ends `error` carries `kokoroUsable`. Refused before the installer started: true, unless the engine reported the package missing or failing to import (no answer is not such a report). After the work: false when the installer, the restore, the import check or the weight files failed (the installer skips files that pass their checksum, so it fails only when a voice file is missing or damaged); the import check does not run when the installer failed. Null when unknown, and on every other job. A retry whose installer failed does not say "Kokoro will run on the CPU".

**Tests:** the retry runs the installer for `'not-installed'` and not for `'no-build'` or null; `ortOutcome` for `swapped` and `cpu-fallback`; it is null on a job that stopped at "Already installed.".

## Task 6 — The banner

**Files:** `src/components/kokoro-cpu-notice.tsx` (new: the sentences), `kokoro-cpu-banner.tsx` (new), `layout.tsx`, `device-panel.tsx`; tests; one Playwright spec.

| Reason | Sentence (banner and runtime card) |
|---|---|
| `no-build` | Kokoro runs on the CPU on this machine, which is slower. Its GPU support is not available for ARM processors yet. Your other voice engines still use the graphics card. |
| `not-installed` | Kokoro runs on the CPU for now, which is slower, because its GPU support is not installed. Your other voice engines still use the graphics card. |

- The banner sits next to `DuplicateBookRepairBanner` in `layout.tsx` and looks like it, with a link **Model Manager** and a **Dismiss** button.
- The dismissal is one `localStorage` value, `<reason>:<appVersion>`. The banner is hidden only while the stored value equals the current one. Nothing clears it: null also means "still loading" or "being updated". So a new version, or another reason, shows it again.
- A server that does not send the field shows nothing.
- `DevicePanel` hides its `cudaVerified === false` line while `kokoroCpuReason` is set.

**Tests:** each sentence; null, a missing field, the loading state and a failed first fetch show nothing and keep the dismissal; dismiss and reload; the same reason with a new version shows again; the `DevicePanel` line with and without a reason. Playwright, with the `/api/info` mock returning a reason: the banner shows, the link opens the Model Manager, Dismiss survives a reload.

## Task 7 — The cards

**Files:** `venv-bootstrap.tsx`, `kokoro-install.tsx`, `step-voice.tsx`, `model-manager.tsx`; tests.

- The runtime card shows the sentence next to the existing AMD line, in its ready state.
- The Kokoro card takes `cpuReason`. Under "Kokoro is installed" it adds "It runs on the CPU on this machine." for `no-build`, and "It runs on the CPU for now." with a button **Try the GPU again** for `not-installed`. The button starts the existing install job. When a job ends `error` with `gpuRetry` and `kokoroUsable: true`, the card stays the installed card and shows the server's sentence by the button, whatever the reason is by then, unless the current status says the package is broken or missing: then the card for that status shows. Any other failed job gets the failure card. A failed or refused job never calls `onInstalled`, because in the Model Manager that restarts the voice engine.
- When a finished job has `ortOutcome: 'cpu-fallback'` and the reason is `not-installed`, the card adds "The GPU support could not be installed. Check your internet connection and free disk space, then try again. The server log has the details."

**Tests:** both cards per reason and for null; the button is there for `not-installed` only and posts the job; the sentence after a job that ended `cpu-fallback`, and not after `swapped`, nor for `no-build` (on ARM every Kokoro install ends `cpu-fallback`, and trying again cannot help).

## Task 8 — Release notes, register, docs

**Files:** `docs/release-notes-next.md`, `RELEASE_NOTES.md`, `docs/testing/onbox-acceptance-register.md` and its live view, `docs/features/282-ort-pip-consistency-marker.md` (the repair text, around lines 107 and 264).

- Both release notes: what changed, and that a machine where setup stopped at this step needs 1.19.0 installed from the download, then **Rebuild the runtime** in the Model Manager.
- Register: one row in Group A (the walkthrough below) and one Blocked row (Linux on ARM with an NVIDIA GPU). There is no such machine here; the reporter of #6170 was asked to try v1.19.

## Review focus

1. A first install on a machine with no network: the requirements step still fails the install.
2. A runtime where nothing loads must never be reported as "Kokoro on the CPU": the install fails, and the reader gives null for `none` and for a package the voice engine reports broken. The gap is in Task 4: a cut-off write that leaves the files in place, until the engine has tried to load Kokoro.
3. A working GPU runtime whose engine install loses the network: `ortSwapComplete` is true, so nothing runs.
4. An older NVIDIA runtime without cuDNN now gets the notice. That is right unless a CUDA toolkit on the machine supplies the libraries. Then `cudaVerified: true` hides it only while Kokoro is loaded: the voice engine reports null before Kokoro loads and after it unloads, so the notice comes back. **Try the GPU again** ends that.
5. A second run of setup on ARM: the stamp matches, so nothing runs and the notice stays.

## Manual acceptance walkthrough (the box)

In a throwaway runtime (`SIDECAR_VENV_DIR`), never the real one:

1. Run setup with the `onnxruntime-gpu` download blocked. It finishes, the stamp says `nvidia`, plain `onnxruntime` is installed.
2. Start the app on it. The banner, the runtime card and the Kokoro card say it. A Kokoro line renders on the CPU and a Qwen line on the GPU.
3. Unblock the download and press **Try the GPU again**. The notices go away and Kokoro reports `cuda`.

## Out of scope

- A newer `onnxruntime-gpu`, and Kokoro on the GPU on ARM (#6319).
- AMD, which already has its own fallback.

## Ship notes

(To be filled in when this ships.)
