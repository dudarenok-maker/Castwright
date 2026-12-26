---
status: active
shipped: null
owner: null
---

# AMD installs move to newer ROCm builds of torch (#6340)

> Status: active (design; not implemented)
> Key files: `server/tts-sidecar/scripts/accelerator-profile.mjs`, `install-torch.mjs`, `bootstrap-venv.mjs`, `venv-migration.mjs`, `server/tts-sidecar/requirements/amd-rocm.txt`, `server/src/tts/venv-bootstrap.ts`, `server/src/upgrade/apply.ts`, `src/components/venv-bootstrap.tsx`
> URL surface: first-run setup (Voice) and Admin → Model Manager, one sentence
> OpenAPI ops: none

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development, one task at a time.

**Goal:** AMD installs get torch builds without the known high-severity hole. An install that cannot use them runs on the CPU or keeps what it has, and says why.

**Architecture:** Two version pins change in the install recipe. Windows needs a check first, because AMD's new files have very long paths. The recipe is also run by older releases during an in-app update, so its shape cannot change.

**Spec:** issue [#6340](https://github.com/dudarenok-maker/Castwright/issues/6340) and the owner decisions below.

**Starts when:** #6319 has merged. It changes the same files. Rebase first, then re-read every quoted string here. If #6319 shipped its fallback (torch 2.11.0) and not 2.14.1, ask the owner whether Linux still moves to 2.14.1.

## The problem

| AMD install | Today | Moves to | Source |
|---|---|---|---|
| Linux container (on `main`, in no release yet) | torch and torchaudio 2.11.0, `rocm7.2` | torch 2.14.1 + torchaudio 2.11.1, `rocm7.14` | `https://download.pytorch.org/whl/rocm7.14` |
| Windows | torch 2.8 and torchaudio 2.6 previews, ROCm 6.4.4 | torch 2.11.0 + torchaudio 2.11.0, `rocm7.14.1` | `https://repo.amd.com/rocm/whl-multi-arch` |

- GHSA-63cw-57p8-fm3p (**high**: a malicious model file can run code) is fixed in torch 2.10. Windows AMD has it today.
- GHSA-rrmf-rvhw-rf47 (low) is fixed in 2.13. Linux gets that fix. Windows does not: AMD's newest Windows build for Python 3.12 is 2.12.0, and it has no matching torchaudio.
- Dependabot does not see any of this, because `amd-rocm.txt` pins no torch.

## Owner decisions (2026-12-26)

1. **Windows goes to 2.11.0, with a path check.** If the folder path is too long, say so and suggest a shorter folder or Windows long paths.
2. **Older Vega cards are dropped** (RX Vega 56/64, Radeon VII). ROCm 7.14 has no files for them. They run on the CPU, and the docs say so. Design 7 makes that happen.
3. **It ships in v1.19.0.** We have no separate AMD card. That does not block the merge, but the release notes must say it is untested on one.

## Measured (2026-12-26)

Read from the package indexes and the wheels' own file lists, unless a row says otherwise.

| Check | Result |
|---|---|
| Longest file path in the Windows packages | 164 characters (RX 9000 card files); 152 for RX 7000; 126 for RX 6000 |
| Longest in today's Windows torch | 137 |
| Windows packages, all cards | 5.8 GB to download, 11.2 GB on disk |
| Linux ROCm packages | 6.8 GB + 1.4 GB for torch to download, about 16 GB on disk (as today) |
| Card support in the new Windows torch | Comes from separate packages. Plain `torch` names none of them; the extra `device-all` installs them all. |
| Linux torch 2.14.1 | Requires `rocm[device-all,libraries]==7.14.*` itself, so it needs no extra |
| Docker's version list (`docker/constraints.txt`) | Every pinned package that torch needs is on the `rocm7.14` index at the pinned version |
| AMD's requirements for ROCm 7.14.1 | Windows 11 25H2 with Adrenalin 26.6.4. Linux: `amdgpu` 30.10.0 to 31.40.1. Radeon RX 7000 and 9000, some Radeon PRO cards, recent Ryzen AI. [Matrix](https://rocm.docs.amd.com/en/docs-7.14.1/compatibility/compatibility-matrix.html) |
| Download reliability | A first trial install stopped after 10 minutes with a read timeout from `repo.amd.com`. pip (25.0.1, the one a new environment gets) kept nothing. With a cache folder, pip keeps every finished file. |
| Real Windows install in a throwaway environment | Works: 11.0 GB, 22 minutes, Python 3.12. The longest path is 164. `amd-rocm.txt` installs on top without moving torch, and `pip check` is clean. Importing torch and torchaudio takes 9 seconds. pip's cache was 5.2 GB. |
| Speech on a real AMD chip | The development laptop has a built-in Radeon 780M (gfx1103). Qwen VoiceDesign and Base speak the right words on it, about 5 times slower than real time ([#1335](https://github.com/dudarenok-maker/Castwright/issues/1335)). Its driver, 32.0.13058.2 from May 2025, is older than AMD asks for. This ran Qwen directly, not the app. |
| Real install at and just past the path limit | `rocm-sdk-device-gfx1200` installs with the environment at 76 characters. At 77, pip stops with `[Errno 2] No such file or directory` and leaves a half-written folder behind. Long paths were off. The error names the full folder path. |

## Design

1. **The path limit.** Windows allows 259 characters. `\Lib\site-packages\` is 19 and the longest file is 164, so the environment's own folder may be at most **76** characters. In a git install (`…\server\tts-sidecar\.venv`, 25 characters) the Castwright folder may be 51. In a versioned install (`…\venv`, 5 characters) it may be 71. The check always uses the environment's folder, never the Castwright folder.
2. **Windows long paths lift the limit.** Read `LongPathsEnabled` with `reg query`, and only when the folder is too long. An answer that cannot be read counts as "off".
3. **What each kind of Windows install does:**

   | How it gets this release | Path fits | Path too long |
   |---|---|---|
   | New install | New torch | CPU, reason `path-too-long` |
   | In-app update from v1.17 or later | New torch | Refused before any pip call; the old release keeps running |
   | In-app update from v1.16 or older | Keeps the **old** torch: those releases use their own recipe | The same |
   | Pinokio update | New torch | The code updates, then `bootstrap-venv.mjs` stops with the sentence in the terminal; the runtime is not touched |
   | Git checkout | Nothing until the user rebuilds the runtime in the Model Manager, or runs `bootstrap-venv.mjs` | Rebuild is refused before anything is removed |

   - v1.17 and v1.18 cannot do the check, but they call our planner before any pip call, with `SIDECAR_VENV_DIR` set by `launch.mjs`. The planner throws there.
   - Rebuild must refuse and not fall back: `rebuild()` has the rule "never remove a runtime that cannot be rebuilt".
   - The rows that keep the old torch are covered by a release note that tells those users to rebuild.
   - Pinokio's usual folder is short enough. Its update script does not change.
4. **Windows stays an `install` plan with a `wheels` list.** The list becomes pip arguments: the two requirements, then `--index-url` and the URL, then `--timeout 120`. The timeout is there because older releases use pip's 15 seconds, and a trial with that failed. v1.17 and v1.18 pass that list to pip unchanged. An `install-index` plan would be the natural shape, but they ignore the plan's own `specs`, read the pins from `amd-rocm.txt`, find none, and refuse the update.
5. **`amd-rocm.txt` must change too.** An existing install only updates when the text of its requirements file changes. The versions are not in that file, so its comment names them, and a test ties the two together.
6. **The CPU fallback removes the new packages.** ROCm now arrives as about 50 separate packages (over 10 GB). Uninstalling only torch would leave them under a `cpu` stamp. Files of a package that failed halfway may stay until the next Rebuild; that is accepted.
7. **A card that torch cannot use falls back to the CPU.** Detection only sees "AMD" or "Radeon" in a name, and the new packages install on any machine. So after the AMD torch step, run a small calculation on the card. If torch sees a card and none can do it, use the existing CPU fallback with the reason `card-unsupported`. If torch sees no card, change nothing: the sidecar already uses the CPU then. A card that is only out of memory counts as working. The limit is 300 seconds with no second try: a stopped test can leave a 780M hung on Windows until a reboot ([ROCm/TheRock#10822](https://github.com/ROCm/TheRock/issues/10822)). Where there is no AMD torch step (Linux outside a container), there is no check. This covers Vega and the graphics in older Ryzen chips. It runs in setup, Rebuild, Pinokio updates and the container's own updates. In-app updates do not run it, so the release note tells those users to rebuild if speech stops working.
8. **A stalled download is retried.** `bootstrap-venv.mjs` runs the AMD torch step up to three times, with `--timeout 120`, `--retries 2` and a temporary cache folder, so finished files are not downloaded again. With no environment folder given (`venvDir` null, as in some tests) it uses `--no-cache-dir`. The folder is `<venv>/.pip-cache`, and is always deleted afterwards. In-app updates keep their single attempt, with the longer timeout. A failure there leaves the old release running.
9. **After a fallback, updates use the installed profile.** Today a machine with `ACCELERATOR=amd` that fell back to the CPU has a `cpu` stamp and an `amd` setting. In-app updates and `bootstrap-venv.mjs` then answer "a fresh reinstall is required" for ever. The container path already solves this in `updateAcceleratorEnv`: when the fallback marker names the same card as the setting, the stamp wins. Use that rule in all three places. Rebuild is how a user tries the card again: it removes the marker first. A v1.18 machine in this state is still refused once, because v1.18 decides; the release note says to remove the `ACCELERATOR` setting for that update.

## Global constraints

1. `planTorchPreinstall(profile, platform)` keeps its name, its first two arguments, its actions and its fields. Older releases call it (`server/src/upgrade/candidate-planner.ts`). It may throw; they treat that as a refusal.
2. `accelerator-profile.mjs` and `install-torch.mjs` import only `node:` builtins and files under `server/tts-sidecar/scripts` and `scripts/lib`. No file read or lazy import when a function runs.
3. Nothing changes for `nvidia`, `cpu` and `apple`, or for AMD on Linux outside a container.
4. Tests never run a real pip, Python or `reg`. Inject them. The default registry probe calls `execSync` from `node:child_process`, so a mock of that module catches it.
5. No folder path in a message a paired device can read. The Rebuild error and the upgrade card show our sentence in the browser, so it gives a length, not a path. For a refused in-app update, paired devices see the existing general sentence ("The new version's install recipe could not be loaded…").
6. The versions in this plan are exact. A newer build needs the Measured table done again.

## Names used by several tasks

```js
// server/tts-sidecar/scripts/accelerator-profile.mjs (task 1)
export const AMD_WIN_LONGEST_FILE = 164;
export const AMD_WIN_MAX_VENV_DIR = 76; // 259 - '\\Lib\\site-packages\\'.length - AMD_WIN_LONGEST_FILE

/** True when Windows long paths are on. `probe(cmd)` returns stdout or throws. Any doubt is false. */
export function windowsLongPathsOn(probe) // boolean

/** null when AMD's Windows files fit, or when the check does not apply: not amd, not win32,
 *  or venvDir is null or ''. It is resolved with `path.win32.resolve`
 *  first, never `path.resolve`, which reads `C:\\…` as a relative path on Linux CI. Otherwise the sentence
 *  AMD_PATH_TOO_LONG. `probe` is only called when the folder is too long. */
export function amdPathProblem({ profile, platform, venvDir, probe }) // string | null

/** Every ROCm package the AMD installs can leave behind, for the CPU fallback. */
export const ROCM_PACKAGES // string[]

// install-torch.mjs (task 1). The third argument is new and optional. Older releases do not pass it.
export function planTorchPreinstall(profile, platform, { venvDir = process.env.SIDECAR_VENV_DIR, probe } = {})

// venv-migration.mjs (task 3). It reads the stamp and `.accelerator-fallback.json` itself.
/** The accelerator setting an update works with: the stamped profile when the setting's card
 *  already fell back, otherwise the setting. */
export function settingForUpdate(setting, venvDir) // string | null
```

`AMD_PATH_TOO_LONG` is a function of the length, and its text is exact:

> The folder of the voice engine runtime has a path of {n} characters. AMD's files need 76 or fewer. Move Castwright to a folder with a shorter path, or turn on long paths in Windows, then try again.

The fallback reasons are the strings `path-too-long`, `card-unsupported` and the existing `rocm-install-failed`.

## Review Focus

1. **A Windows AMD user updates from inside v1.17 or v1.18.** It must either install the new torch or stop before pip. Task 4 runs those releases' own code.
2. **An existing AMD install that never moves**, because only the recipe changed. Task 1's overlay test.
3. **Torch installs but supports no card**, because `device-all` was lost. Task 1 checks the exact string; task 6 checks the installed packages.
4. **A working AMD runtime is lost** because Rebuild ran with a path that is too long. Task 3.
5. **A machine with an old Radeon gets a voice engine that cannot speak.** Task 2.

## Task 1 — The recipe and the path check

**Files:** `accelerator-profile.mjs`, `install-torch.mjs`, `requirements/amd-rocm.txt`; tests `server/src/tts/accelerator-profile.test.ts`, `server/src/tts/install-torch-helpers.test.ts`.

**Produces:** the names above.

- [ ] Replace the expectations for the old versions in `accelerator-profile.test.ts` and `install-torch-helpers.test.ts` (search for `rocm7.2`, `2.8.0a0` and `rocm-rel-6.4.4`), and write the failing tests:
  - `installRecipe('amd', 'win32').torchPreinstall` equals `{ wheels: ['torch[device-all]==2.11.0+rocm7.14.1', 'torchaudio==2.11.0+rocm7.14.1', '--index-url', 'https://repo.amd.com/rocm/whl-multi-arch', '--timeout', '120'] }`.
  - In a container, `installRecipe('amd', 'linux').torchPreinstall` equals `{ source: 'index', url: 'https://download.pytorch.org/whl/rocm7.14', specs: ['torch==2.14.1+rocm7.14', 'torchaudio==2.11.1+rocm7.14'] }`. Outside one it is still `{ wheels: [] }` (control: passes before the change).
  - `amd-rocm.txt` contains `2.11.0+rocm7.14.1`, `2.14.1+rocm7.14` and `2.11.1+rocm7.14`. The test takes them from the recipe and does not type them again.
  - `AMD_WIN_MAX_VENV_DIR === 259 - '\\Lib\\site-packages\\'.length - AMD_WIN_LONGEST_FILE`.
  - `amdPathProblem` for amd on win32: 76 characters → null and `probe` not called; 77 with the probe answering `0x0` → the sentence with 77 in it; 77 with `0x1` → null; 77 with a probe that throws → the sentence. `nvidia` on win32 and `amd` on linux at 200 characters → null. A `venvDir` of null or `''` → null.
  - The sentence does not contain the folder.
  - `planTorchPreinstall('amd', 'win32')` with `SIDECAR_VENV_DIR` at 77 characters throws the sentence; at 76, or unset, it returns the `install` plan. `planTorchPreinstall('nvidia', 'win32')` does not throw (control). An injected `venvDir` and `probe` win over the defaults.
- [ ] Run `npm --prefix server run test -- src/tts/accelerator-profile.test.ts src/tts/install-torch-helpers.test.ts`. The new tests fail.
- [ ] Implement. The default probe runs `reg query HKLM\SYSTEM\CurrentControlSet\Control\FileSystem /v LongPathsEnabled` with `windowsHide: true` and a 5 second timeout; "on" is `0x1` in its output. `ROCM_PACKAGES` is `triton-rocm`, `rocm`, `rocm-bootstrap`, `rocm-sdk-core`, `rocm-sdk-libraries`, then `rocm-sdk-device-<id>` and `amd-torch-device-<id>` for the ids in both indexes (`gfx908 gfx90a gfx942 gfx950 gfx1010 gfx1011 gfx1012 gfx1030 gfx1031 gfx1032 gfx1033 gfx1034 gfx1035 gfx1036 gfx1100 gfx1101 gfx1102 gfx1103 gfx1150 gfx1151 gfx1152 gfx1153 gfx1200 gfx1201 gfx1250`), and `amd-torch-device-gfx11`, `-gfx110x`, `-gfx115x`, `-gfx12-0`.
- [ ] Correct the comments that become false: "AMD: from explicit `{wheels:[…]}` (alpha ROCm previews)" and "ROCm wheels for amd on win32" in `install-torch.mjs`; the S0.2 paragraph and the JSDoc of `installRecipe`; the notes in `amd-rocm.txt`, including "Windows AMD stays on ROCm torch 2.8, so it is inert there" (torchcodec is needed on both now). Say in `install-torch.mjs` why Windows is not an `install-index` plan (Design 4). Its command line prints a thrown message and exits 1, without a stack.
- [ ] Update the old versions in `bootstrap-venv-helpers.test.ts` too, so this commit is green. Keep what each test proves.
- [ ] Run the three files: pass. Commit: `fix(sidecar): move AMD installs to newer ROCm builds of torch (#6340)`.

## Task 2 — Setup and the CPU fallback

**Files:** `bootstrap-venv.mjs`; test `server/src/tts/bootstrap-venv-helpers.test.ts`.

**Consumes:** `amdPathProblem`, `planTorchPreinstall`'s third argument, `ROCM_PACKAGES`.

**Produces:** `installForProfile` takes one more optional argument after its last one (#6170 adds `ortLoads`; that one keeps its position): `{ probe, runPython }`. `probe` is the registry probe. `runPython(venvPy, args, options)` is the function `updateCoquiPackages` already uses. `main()` takes `probe` next to `runPip` and `runPython`, and passes both on.

- [ ] Write the failing tests:
  - **Too long:** `installForProfile` for `amd` on `win32` with a 77-character folder and long paths off returns `cpu` and writes `{ requested: 'amd', effective: 'cpu', reason: 'path-too-long' }`. No pip call names a ROCm package or `amd-rocm.txt`: nothing was installed, so the uninstall step is skipped too.
  - **Fits:** at 76 characters the first pip call is `install --cache-dir <venv>/.pip-cache --retries 2` plus the six `wheels` entries, and the profile is `amd`. In a Linux container it is `install --cache-dir <venv>/.pip-cache --retries 2`, the two `specs`, `--index-url` with its URL, and `--timeout 120`.
  - **Retry:** torch fails twice, then works → profile `amd`, three identical calls. It fails three times → profile `cpu`, reason `rocm-install-failed`. The fake pip creates `.pip-cache`; in both cases it is gone at the end.
  - **Card check:** after torch and before the overlay, `runPython` runs once, with `timeout: 300000`. Exit code 0 → profile `amd`. Exit code 3 → profile `cpu`, reason `card-unsupported`, and `amd-rocm.txt` is never installed. Exit code 4 (torch does not import), or any other code → profile `cpu`, reason `rocm-install-failed`. A timeout (`error.code` is `ETIMEDOUT`; the status is then null, as it also is after a crash) → `card-unsupported`, with no second try. The fake `runPython` returns that shape.
  - **No torch step, no check:** `amd` on Linux outside a container never calls `runPython` (control).
  - **Clean-up:** when ROCm packages were attempted, the fallback's first call is `uninstall -y torch torchaudio` followed by every name in `ROCM_PACKAGES`.
  - **In place:** `main()` on an existing `amd` runtime whose requirements changed, at 77 characters: exits 1, prints the sentence, makes no pip call, and leaves the stamp unchanged.
- [ ] Run `npm --prefix server run test -- src/tts/bootstrap-venv-helpers.test.ts`: the new tests fail. Implement, run again: pass.
  - The card check is a Python snippet. It exits 4 when `import torch` fails, and 0 when `torch.cuda.is_available()` is false. Then it multiplies two 64×64 tensors on each card and moves the sum to the CPU. It exits 0 as soon as one card gives a result, raises `torch.cuda.OutOfMemoryError`, or raises any error whose text contains `out of memory`; and 3 when every card failed.
  - `defaultRunPython` passes on only `capture` today. It must pass `timeout` too, or a hung card blocks setup for ever.
- [ ] Correct what becomes false in this file: the `installCpuFallback` comment that names `2.11.0+rocm7.2`, "alpha previews" in the JSDoc, the log line that counts `wheels` (it would count the options as wheels), and the log line that always blames the driver.
- [ ] Commit: `fix(sidecar): check the path, the card and the download on AMD installs (#6340)`.

## Task 3 — Rebuild, and updates after a fallback

**Files:** `server/src/tts/venv-bootstrap.ts`, `server/src/tts/runtime-rebuild.ts`, `server/src/upgrade/apply.ts`, `server/tts-sidecar/scripts/venv-migration.mjs`, `bootstrap-venv.mjs`, and the `.d.mts` declarations beside the changed scripts; tests `venv-bootstrap.test.ts`, `venv-migration.test.ts`, `runtime-rebuild.test.ts`, `bootstrap-venv-helpers.test.ts` (in `server/src/tts/`) and `server/src/upgrade/apply.test.ts`.

**Consumes:** `amdPathProblem`. **Produces:** `settingForUpdate`.

- [ ] Write the failing tests:
  - **Rebuild refuses:** the profile that Rebuild would install (`wantedProfile` of `readRuntimeRebuildInfo`) is `amd`, the path is too long, and the stamp is not `cpu` → the job ends in `error` with the sentence, the runtime folder still exists, and the supervisor was not asked to stop. With another wanted profile, or the stamp `cpu`, Rebuild goes ahead (controls).
  - **The rule:** with the setting `amd`, the stamp `cpu` and a marker for `amd`, `settingForUpdate` returns `cpu`. It returns the setting when the marker is missing, unreadable or for another card, or there is no stamp. A null setting stays null.
  - **In-app update:** `ACCELERATOR=amd`, stamp `cpu`, marker `amd` → `resolveRequired` uses the `cpu` overlay and the phase is not `needs-reinstall`.
  - **`main()`:** the same state with unchanged requirements → exit 0, and the log says that the AMD card could not be used earlier and that Rebuild tries it again.
- [ ] Run the five files: the new tests fail. Implement: `updateAcceleratorEnv`, `apply.ts` (`effectiveProfile`) and `main()` all call `settingForUpdate`. The path check is the first thing in `rebuild()`, next to the Python check. Check the path first, and ask for the wanted profile only when it is too long, because that can probe the card for up to 11 seconds. Run again: pass.
- [ ] Commit: `fix(server,sidecar): keep a working AMD runtime, and update after a CPU fallback (#6340)`.

## Task 4 — In-app updates from v1.17 and v1.18

**Files:** tests only: `server/src/upgrade/apply.candidate-planner.test.ts`. If a test here needs a change in `apply.ts` to pass, stop and report it: released versions cannot be changed.

- [ ] Add tests that load the **real** planner files as the candidate (they pass at once, because task 1 did the work), with `ACCELERATOR=amd` and `process.platform` stubbed to `win32`:
  - The first pip call is `-m pip install --no-cache-dir` plus the six `wheels` entries, in order.
  - With `SIDECAR_VENV_DIR` at 77 characters and long paths off, `loadPlanner` rejects with the sentence, and `run` is never called.
  - `applyUpgrade` then ends with `phase: 'load-planner'`, the pointer unchanged, and an `errorLan` without the folder.
- [ ] Prove that they can fail: remove the throw from `planTorchPreinstall`, see the 77-character tests fail, and put it back.
- [ ] Prove it against the old releases' own code, once for `v1.17.0` and once for `v1.18.0`. Extract `server/src/upgrade` and what it imports from the tag into a throwaway folder outside the repo, point its loader at this branch, and run the same two cases with a fake `run`. Put the command and its output in the PR. Do not commit the copy.
- [ ] Commit: `test(server): an in-app update installs or refuses the new AMD torch (#6340)`.

## Task 5 — The app says why

**Files:** `src/components/venv-bootstrap.tsx`; test `src/components/venv-runtime.test.tsx` (it already tests the fallback line).

- [ ] Write the failing test: with `fallback: { wanted: 'amd', reason: 'path-too-long' }` the note reads exactly:

  > Your AMD card could not be used, because the path of the Castwright folder is too long for AMD's files. Running on the CPU. Move Castwright to a folder with a shorter path, or turn on long paths in Windows, then rebuild the runtime in the Model Manager.

  With `rocm-install-failed` or `card-unsupported` the note is unchanged (control).
- [ ] Run `npm run test -- src/components/venv-runtime.test.tsx`: it fails. Implement, run again: pass.
  The sentence names the Model Manager because only that page passes `allowRebuild`; the setup wizard shows no Rebuild button here.
- [ ] Commit: `fix(frontend): say when a long folder path keeps an AMD card unused (#6340)`.

## Task 6 — Real installs

Only the last step needs an AMD chip. Set `ACCELERATOR=amd` for all of them, because this PC also has NVIDIA cards. On Windows, every other step must hide the Radeon chip with `HIP_VISIBLE_DEVICES=-1`, so that nothing runs on it. Record commands, versions, times and sizes in the Measured table. Also record the largest disk use during each install. Use folders outside the repo, and remove them afterwards.

- [ ] **Linux.** Build the image from the branch. Run it with `ACCELERATOR=amd` on an empty volume, and install the runtime. It must end with the stamp `amd`, torch `2.14.1+rocm7.14`, torchaudio `2.11.1+rocm7.14` and a clean `pip check`. `import torch, torchaudio, torchaudio.compliance.kaldi, qwen_tts` works. A `cpu` stamp is a failure.
- [ ] **Windows, first check.** As soon as a Windows runtime has the new torch, `torch.cuda.device_count()` prints 0 with `HIP_VISIBLE_DEVICES=-1` set. AMD does not document `-1`. If it prints 1, stop and do no other Windows step.
- [ ] **Windows, existing install.** Install with `main`'s recipe (torch 2.8), then run this branch's `bootstrap-venv.mjs` over it. It ends as in the next step, and `pip check` is clean.
- [ ] **Windows.** Run `bootstrap-venv.mjs` with `ACCELERATOR=amd` and `SIDECAR_VENV_DIR` at a short path. Same checks, with torch `2.11.0+rocm7.14.1`. `pip list` shows `amd-torch-device-gfx1201` and `rocm-sdk-device-gfx1201`.
- [ ] **Windows, too long.** The same at 77 characters: a working CPU install, the marker's reason is `path-too-long`, and no ROCm package was downloaded.
- [ ] **The fallback cleans up.** Make the overlay step fail after a real Linux ROCm install. `pip list` then shows no `rocm` package, and the runtime works on the CPU.
- [ ] **Coqui.** Install it through the app in the Linux container. It must not change torch.
- [ ] **The card check itself.** Run the snippet with this PC's normal NVIDIA environment: it exits 0. Change the calculation so that it raises an error: it exits 3.
- [ ] **The app on the Radeon 780M.** Ask the owner for a time first, because a hang needs a reboot, which stops everything else on this PC. Never stop a run on it early: closing the app force-kills the voice engine, so wait until the chapter is finished and the engine is idle. In the Windows runtime from above, without `HIP_VISIBLE_DEVICES`: the card check exits 0, the app starts with `ACCELERATOR=amd` and reports the AMD card, a VoiceDesign voice can be made, and one short chapter renders on the card. If there is no time before the merge, this becomes an acceptance row.
- [ ] Commit the table: `docs(docs): plan 314, measured AMD installs (#6340)`.

## Task 7 — Documents

**Files:** `INSTALL.md`, `docs/wiki/Installing-Castwright.md`, `docs/wiki/Troubleshooting.md`, `server/tts-sidecar/README.md`, `docs/testing/onbox-acceptance-register.md` and its live view, `docs/release-notes-next.md`, `RELEASE_NOTES.md`, `docs/features/INDEX.md`, this file.

- [ ] INSTALL.md, the wiki copy and the sidecar README: the new versions and sources; the cards and drivers from the Measured table, with a link to AMD's matrix; Vega, Radeon VII and the graphics in older Ryzen chips run on the CPU; RX 6000 cards are not on AMD's list, but their files are included, so they may work; AMD lists only Windows 11 25H2, so older Windows versions may not work; an older driver may still work, as it did here; the Windows path limit (51 characters for a git install, 71 for a versioned one) and how to turn on long paths. Keep "experimental", and say "tried on a built-in Radeon 780M, not on a separate AMD card". If task 6's app step was not run, say that only the speech model was tried on it, not the app.
- [ ] INSTALL.md's troubleshooting section and `Troubleshooting.md` tell AMD users on the CPU to update the driver. Add the other two causes: a long folder path, and a card without ROCm files. Also say: if speech hangs on a built-in Radeon and stays hung, restart the PC.
- [ ] The disk table in INSTALL.md and the wiki copy: use the peak that task 6 measured. The temporary cache holds a second copy of every download until the install ends.
- [ ] INSTALL.md and the wiki copy: on a machine with two Radeon devices the app takes the first one, so the user may have to choose the device.
- [ ] Correct the size sentences only if task 6 measured something else: `src/components/venv-runtime.ts`, `server/src/routes/setup-diagnosis.ts`, `src/lib/api.ts`, INSTALL.md.
- [ ] Register: this PC has a Radeon 780M, so correct every row that says it has no AMD hardware.
  - BLK101 stays blocked. It keeps only the app detecting an AMD card by itself.
  - BLK102 needs only `ACCELERATOR=amd` and an unreachable package index. Run it together with task 6's fallback step and record the result, or move it to the group for this PC. Correct section 7 of `ort-marker-onbox-acceptance.md` too.
  - BLK106 stays blocked unless the 780M can show what it asks for; correct its reason.
  - Task 6's app step is recorded as run, or becomes an owed row in the group for this PC.
- [ ] Register: BLK109 names `2.11.0+rocm7.2`; change it to the new pair. Add one Blocked row for a separate card on Windows (take the ID from the group's `next-id` marker): on Windows 11 with a Radeon RX 7000 or 9000, setup ends with the stamp `amd`, Qwen speaks on the card, and a VoiceDesign voice can be made. Update the live view, run `npm run register:build` and `npm run check:onbox-register`, and follow `docs/testing/onbox-acceptance-register-publishing.md`.
- [ ] Release notes, both files. Say:
  - which versions Windows moves to, and that it closes the high-severity hole. Do not say that Linux "moved": no release had it.
  - who must act: Windows AMD users on a git checkout, or updating from v1.16 or older, must rebuild the runtime in the Model Manager. So must anyone whose voice engine stops speaking after the update.
  - a v1.17 or v1.18 user who set `ACCELERATOR=amd` but runs on the CPU must remove that setting and restart the app before the update.
  - which cards run on the CPU, the driver and Windows version AMD asks for, and the Windows path limit.
  - that Windows still has one low-severity torch issue, which AMD has no build for yet.
  - that **we have not tested this on a separate AMD card**, only on a built-in Radeon 780M. If task 6's app step was not run, say that only the speech model was tried there, not the app.
- [ ] Commit: `docs(docs): AMD torch versions, cards and path limit (#6340)`.

## Task 8 — Verify and open the PR

- [ ] `npm run verify:fast:branch`, and `npm run check:cycles`.
- [ ] PR title `fix(sidecar,server,frontend): move AMD installs to newer ROCm builds of torch (#6340)`, body with `Closes #6340`, task 4's v1.17 and v1.18 output and task 6's table. Then the `pr-review-gate` pass.
- [ ] Watch item, in the PR body and as a comment on #893: AMD on Windows reaches torch 2.13 when `repo.amd.com/rocm/whl-multi-arch` has a Python 3.12 Windows build of it **and** a torchaudio that accepts it.

## Out of scope

- AMD on Linux outside a container. It has no ROCm install today.
- Installing only the files for the card in the machine. It would save about 5 GB and allow longer paths on RX 6000 and 7000 cards, but it needs reliable card detection, which we cannot test.
- Kokoro on an AMD GPU (#819) and testing on a separate card (#1335).

## Ship notes

(Filled in when the status becomes `stable`.)
