---
status: active
shipped: null
owner: null
---

# AMD installs move to newer ROCm builds of torch (#6340)

> Status: active (merged in PR #6789 for v1.19.0; the app ran on the Radeon 780M on 2026-12-30; Windows long paths and a separate card are still owed, see the on-box register)
> Key files: `server/tts-sidecar/scripts/accelerator-profile.mjs`, `install-torch.mjs`, `bootstrap-venv.mjs`, `server/tts-sidecar/requirements/amd-rocm.txt`, `server/src/tts/venv-bootstrap.ts`, `server/src/tts/runtime-rebuild.ts`, `src/components/venv-bootstrap.tsx`
> URL surface: first-run setup (Voice) and Admin → Model Manager, a few sentences
> OpenAPI ops: none new; one more value for `needsRebuild`

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development, one task at a time.

**Goal:** AMD installs get torch builds without the known high-severity hole. An install that cannot use them runs on the CPU or keeps what it has, and says why.

**Architecture:** Two version pins change in the install recipe. Windows needs a check first, because AMD's new files have very long paths. The recipe is also run by older releases during an in-app update, so its shape cannot change.

**Spec:** issue [#6340](https://github.com/dudarenok-maker/Castwright/issues/6340) and the owner decisions below.

**Started:** 2026-12-29, after #6319, #6170, #1228 and #6562 merged. #6319 shipped torch 2.14.1, so Linux moves to 2.14.1 too. The `docker/constraints.txt` row was repeated that day. Older releases are refused by a throw in `planTorchPreinstall`, as #6319 and #6562 do it. Rebuild and Pinokio Reset are refused by `bootstrap-venv.mjs --check`.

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
4. **The app tells users who still have the old torch.** Release notes alone are not enough.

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
| Docker's version list (`docker/constraints.txt`) | Every pinned package that torch needs is on the `rocm7.14` index at the pinned version. Repeated 2026-12-29 with the list of #1228 and #6170: still true. |
| AMD's requirements for ROCm 7.14.1 | Windows 11 25H2 with Adrenalin 26.6.4. Linux: `amdgpu` 30.10.0 to 31.40.1. Radeon RX 7000 and 9000, some Radeon PRO cards, recent Ryzen AI. [Matrix](https://rocm.docs.amd.com/en/docs-7.14.1/compatibility/compatibility-matrix.html) |
| Download reliability | A first trial install stopped after 10 minutes with a read timeout from `repo.amd.com`. pip (25.0.1, the one a new environment gets) kept nothing. With a cache folder, pip keeps every finished file. |
| Real Windows install in a throwaway environment | Works: 11.0 GB, 22 minutes, Python 3.12. The longest path is 164. `amd-rocm.txt` installs on top without moving torch, and `pip check` is clean. Importing torch and torchaudio takes 9 seconds. pip's cache was 5.2 GB. Measured before #1228, with `qwen-tts` 0.1.1 and Transformers 4.57.3. The 2026-12-29 rows below repeat it with today's requirements. |
| Speech on a real AMD chip | The development laptop has a built-in Radeon 780M (gfx1103). Qwen VoiceDesign and Base speak the right words on it, about 5 times slower than real time ([#1335](https://github.com/dudarenok-maker/Castwright/issues/1335)). Its driver, 32.0.13058.2 from May 2025, is older than AMD asks for. This ran Qwen directly, not the app. |
| The app on the Radeon 780M (2026-12-30, commit `e12f29113`) | New install in 14.5 minutes, card check passed on the chip, stamp `amd`. Three VoiceDesign voices in 90, 42 and 71 s. A 12-line chapter: 44.7 s of audio in 61.2 s, every word right by transcript. No hang. [Results](../testing/onbox-2026-12-30/6340-radeon-780m.md). |
| Built-in Radeon chips | Today's Windows build already supports the 780M (gfx1103) and Ryzen AI chips (gfx1150, gfx1151), so this plan does not switch them on for the first time. It adds the RX 5000 series, more of the RX 6000 series and the small graphics in Ryzen 6000 and 7000 processors. It drops gfx906 (Radeon VII). On the same three sentences the 780M took 5 to 7 times real time, and this PC's processor 13 to 18 times. |
| Real install at and just past the path limit | `rocm-sdk-device-gfx1200` installs with the environment at 76 characters. At 77, pip stops with `[Errno 2] No such file or directory` and leaves a half-written folder behind. Long paths were off. The error names the full folder path. |
| Real Linux install in Docker (2026-12-29, commit `1e7c1084d`) | `docker build -t castwright-6340-amd:branch .` (583 MB image), then `docker run` with `ACCELERATOR=amd`, empty volumes and no GPU, then `POST /api/setup/venv/bootstrap`. Ends with stamp `{"pythonTag":"cp312","profile":"amd","reqHash":"5dc72a0c2a77d1add2ad6666db17473ec762ccdbb0a938d2fe8d8e2a6a272773","builtVersion":"1.18.0"}` and no fallback marker. |
| Linux install: packages | torch 2.14.1+rocm7.14, torchaudio 2.11.1+rocm7.14, transformers 5.15.1, onnxruntime 1.32.0, kokoro-onnx 0.5.0, qwen-tts-hf 0.1.1.post1. `pip check`: `No broken requirements found.` `import torch, torchaudio, torchaudio.compliance.kaldi, qwen_tts` works (`torch.cuda.is_available()` is false without a card). |
| Linux install: time and size | 31 minutes. 10.1 GB downloaded (container network counter). Largest disk use 37.4 GB above the starting level (sampled every 15 seconds). The runtime takes 19.0 GB afterwards, and pip's temporary cache is gone. |
| Coqui on that runtime, installed through `POST /api/coqui/install` | 7 minutes. torch and torchaudio unchanged (same versions, same file times), torchcodec 1.0.0, coqui-tts 0.27.5, `pip check` clean, runtime 19.8 GB. `from TTS.api import TTS` works after `coqui_compat.prepare_coqui_import()`, as the sidecar calls it. |
| `Could not open libnuma` in Docker | Importing torch still prints it with `libnuma1` installed: rocSHMEM asks for `libnuma.so`, and the package has only `libnuma.so.1`. With a `libnuma.so` link in a throwaway container the line is gone. The import works either way. |
| Card check, run with this PC's NVIDIA environment (torch 2.11.0+cu128) | Unchanged: exit 0. With the calculation changed to raise an error: exit 3. |
| CPU fallback after a real Linux ROCm install (2026-12-29, image built from `1e7c1084d`) | `bootstrap-venv.mjs python3.12` run directly in the container with `ACCELERATOR=amd`, no GPU, and a mounted copy of `amd-rocm.txt` with a package that does not exist added. The real ROCm torch 2.14.1 installed (87 minutes on a slow connection), the overlay step failed, and the CPU fallback finished in 4 minutes, exit 0. `pip list` shows no `rocm`, `amd-torch` or `triton` package; `pip check` is clean; torch 2.14.1+cpu and torchaudio 2.11.1+cpu import and calculate on the CPU; stamp profile `cpu`, marker reason `rocm-install-failed`. The runtime takes 1.7 GB. An empty folder tree, `site-packages/_rocm_sdk_libraries` (no files, no links), stays behind. Largest disk use and download size were not recorded for this run. |
| BLK102 recipe in the Linux container (2026-12-29, image built from `1e7c1084d`) | `ACCELERATOR=amd`, the ROCm index URL pointed at an unreachable address, a stale ORT marker planted, `bootstrap-venv.mjs` run directly (not through the app's API). Three torch tries failed, then the CPU fallback ran, exit 0. The marker was deleted before the fallback's first pip call; `onnxruntime` 1.32.0 from `cpu.txt` installed as a normal pip package and no new marker was written; stamp profile `cpu`, fallback marker `{"requested":"amd","effective":"cpu","reason":"rocm-install-failed"}`; torch 2.14.1+cpu calculates, `pip check` clean. |
| Real Windows install (2026-12-29, commit `342731141`) | `bootstrap-venv.mjs py -3.12` with `ACCELERATOR=amd`, the Radeon 780M hidden (`HIP_VISIBLE_DEVICES=-1`), long paths off, the environment at 76 characters. Stamp `amd`, no fallback marker, torch and torchaudio 2.11.0+rocm7.14.1, transformers 5.15.1, qwen-tts-hf 0.1.1.post1, `amd-torch-device-gfx1201` and `rocm-sdk-device-gfx1201` present, `pip check` clean, torch, torchaudio and `qwen_tts` import. 11.3 GB, the cache is gone. 86 minutes on a busy PC with a slow connection. The largest disk use was not measured. |
| Windows, 77 characters (2026-12-29, commit `1e7c1084d`) | A working CPU install: stamp `cpu`, reason `path-too-long`, torch 2.14.1+cpu, `pip check` clean, no AMD file downloaded. |
| Windows, this branch over `main`'s torch 2.8 (2026-12-29, commit `342731141`) | Ends as the new install does, in 13 minutes. An earlier try lost its connection during the download: exit 1, "The voice engine runtime was not changed", and the old runtime kept its packages, stamp and imports. |
| CPU fallback after a real Windows ROCm install (2026-12-29, commit `342731141`) | `torch` uninstalled first, so that setup sees a changed torch, and the overlay made to fail with a pip constraint. Stamp `cpu`, reason `rocm-install-failed`, torch 2.14.1+cpu, no `rocm` or `amd-torch` package left, `pip check` clean, 1.6 GB. 5 minutes. |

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
   | Pinokio Reset | New torch | Stopped before anything is removed, when the runtime is not a CPU one |
   | Git checkout | Nothing until the user rebuilds the runtime in the Model Manager, or runs `bootstrap-venv.mjs` | Rebuild is refused before anything is removed |

   - v1.17 and v1.18 cannot do the check, but they call our planner before any pip call, with `SIDECAR_VENV_DIR` set by `launch.mjs`. The planner throws there. Without `SIDECAR_VENV_DIR` (an in-app update that `launch.mjs` did not start) the planner cannot check.
   - Rebuild must refuse and not fall back: `rebuild()` has the rule "never remove a runtime that cannot be rebuilt".
   - The rows that keep the old torch get a notice in the Model Manager (Design 10) and a release note. A refused in-app update is the exception: the old release keeps running and has no such notice, so only the release note tells those users about the security hole.
   - Pinokio's usual folder is short enough (54 characters). Its update script does not change. Its Reset guard does.
4. **Windows stays an `install` plan with a `wheels` list.** The list becomes pip arguments: the two requirements, then `--index-url` and the URL, then `--timeout 120`. The timeout is there because older releases use pip's 15 seconds, and a trial with that failed. v1.17 and v1.18 pass that list to pip unchanged. An `install-index` plan would be the natural shape, but they ignore the plan's own `specs`, read the pins from `amd-rocm.txt`, find none, and refuse the update.
5. **`amd-rocm.txt` must change too.** An existing install only updates when the text of its requirements file changes. The versions are not in that file, so its comment names them, and a test ties the two together.
6. **The CPU fallback removes the new packages.** ROCm now arrives as about 50 separate packages (over 10 GB). Uninstalling only torch would leave them under a `cpu` stamp. Files of a package that failed halfway may stay until the next Rebuild; that is accepted. When a later install ends as `amd`, the old fallback marker is deleted, or the app would keep saying that the card could not be used.
7. **A card that torch cannot use falls back to the CPU.** Detection only sees "AMD" or "Radeon" in a name, and the new packages install on any machine. So after the AMD torch step, run a small calculation on the card, but only when that step changed the installed torch, there was none before, or a check is still owed. A check is recorded as owed in `<venv>/.amd-card-check-owed`, written before the torch step, so that a run which ends before the check has answered (closed, or a hung card) gets one next time. The file is removed when the check passes, when a CPU fallback has completed, and when the run that wrote it left torch as it was, whether the torch step failed or had nothing to change. Otherwise it stays. Writing and removing it are best effort. If the check ends badly, use the existing CPU fallback. The reason is `rocm-install-failed` only when torch does not import (exit 4) or the check's process could not be started. Every other non-zero or missing exit code, a crash and the time limit included, gives `card-unsupported`. If torch sees no card, change nothing and print one `[amd-card-check]` line saying that the CPU is used: the sidecar already uses the CPU then. A card that is only out of memory counts as working. The limit is 300 seconds with no second try: a stopped test can leave a 780M hung on Windows until a reboot ([ROCm/TheRock#10822](https://github.com/ROCm/TheRock/issues/10822)). Where there is no AMD torch step (Linux outside a container), there is no check. This covers Vega and the graphics in older Ryzen chips. It runs in setup, Rebuild, Pinokio updates and the container's own updates. In-app updates do not run it, so the release note tells those users to rebuild if speech stops working.
8. **A stalled download is retried.** `bootstrap-venv.mjs` runs the AMD torch step up to three times, waiting 15 seconds before the second try and 60 seconds before the third (a connection that dropped for a moment used up all three within seconds in a measured run on 2026-12-29), with `--timeout 120`, `--retries 2` and a temporary cache folder, so finished files are not downloaded again. With no environment folder given (`venvDir` null, as in some tests) it uses `--no-cache-dir`. The folder is `<venv>/.pip-cache`, and is always deleted afterwards. In-app updates keep their single attempt, with the longer timeout. A failure there leaves the old release running.
9. **A failed update does not remove a working AMD runtime.** The CPU fallback was written for a new install, and it uninstalls before it downloads, so a lost connection could leave no torch at all. When `bootstrap-venv.mjs` updates an existing `amd` runtime that has a torch installed, compare the name of the `torch-*.dist-info` folder before and after. It stops with exit code 1 and changes nothing else (no marker, no stamp, no uninstall, no CPU install) in two cases: the torch step failed and torch is unchanged; or the torch step succeeded, the card check did not reject the card (it passed, or was not needed), and a later step (requirements or ONNX) failed. In the second case torch may have changed. pip downloads everything before it replaces a package, the new Windows torch was measured speaking with the older packages (Measured), and the old stamp makes the next update finish the job. The message says whether torch changed. The CPU fallback remains for a new install, a runtime with no torch, a torch step that failed and left torch changed or missing, and a card that the check rejects.
10. **An outdated AMD runtime says so.** On Windows, when the stamp is `amd` and the installed torch is older than 2.10, `needsRebuild` gets the new value `torch`. The Model Manager then shows its existing "needs a rebuild" card with one new sentence. Nothing is blocked: the engine keeps running. The owner chose this place, so a user who never opens the Model Manager sees only the release note.
11. **After a fallback, updates use the installed profile.** Today a machine with `ACCELERATOR=amd` that fell back to the CPU has a `cpu` stamp and an `amd` setting. In-app updates and `bootstrap-venv.mjs` then answer "a fresh reinstall is required" for ever. The container path already solves this in `updateAcceleratorEnv`: when the fallback marker names the same card as the setting, the stamp wins. Put that rule into `resolveInstallProfile`, which `main()`, our own in-app update and those of v1.17 and v1.18 all call. So one change fixes all of them, and the older releases need no manual step. Rebuild removes the stamp and the marker first, so it still tries the card again.
12. **Pinokio does not stop on a failed AMD attempt.** Pinokio stops a script on `error:` or `errno ` in its output, and pip prints both although a retry or the CPU fallback follows. `bootstrap-venv.mjs` runs the pip calls of an AMD attempt through `relayPip`, which passes the output on as it arrives with `error -` and `errno=`. The card check's output, stdout and stderr with torch's own warnings and tracebacks, is rewritten the same way, after the check ends: its Python stays the direct child, so the 300 s limit ends Python itself, and no output size limit applies. The long-path registry query (`reg query`) keeps its stderr to itself. A setup that really fails still exits non-zero, and `run-step.js` prints its `Error:` line.

## Global constraints

1. `planTorchPreinstall(profile, platform)` keeps its name, its first two arguments, its actions and its fields. Older releases call it (`server/src/upgrade/candidate-planner.ts`). It may throw; they treat that as a refusal.
2. `accelerator-profile.mjs` and `install-torch.mjs` import only `node:` builtins and files under `server/tts-sidecar/scripts` and `scripts/lib`. No lazy import when a function runs, and no read of a file next to the module, because the copy is deleted by then. Reading the marker in the runtime's folder is fine.
3. Nothing changes for `nvidia`, `cpu` and `apple`, or for AMD on Linux outside a container. One exception, from Design 9: there, a failed requirements step during an update of an `amd` runtime with torch installed now keeps the runtime and exits 1, instead of falling back to the CPU.
4. Tests never run a real pip, Python or `reg`. Inject them. The default registry probe calls `execSync` from `node:child_process`. Tests that reach a default probe mock `execSync` there, return `''`, and assert that the mock received the `reg query` command. Without that assertion the test passes here with a real `reg`, and fails only on a Windows PC with long paths on. Tests of the path limit build folders of exactly 76 and 77 characters; no other test may depend on the length of the temp folder. Tests of `resolveInstallProfile` and `planTorchPreinstall` unset `SIDECAR_VENV_DIR`, as `runtime-rebuild.test.ts` does.
5. No folder path in a message a paired device can read. The Rebuild error and the upgrade card show our sentence in the browser, so it gives a length, not a path. For a refused in-app update, paired devices see the existing general sentence ("The new version's install recipe could not be loaded…").
6. The versions in this plan are exact. A newer build needs the Measured table done again.

## Names used by several tasks

```js
// server/tts-sidecar/scripts/accelerator-profile.mjs (task 1)
export const AMD_WIN_LONGEST_FILE = 164;
export const AMD_WIN_MAX_VENV_DIR = 76; // 259 - '\\Lib\\site-packages\\'.length - AMD_WIN_LONGEST_FILE

/** True when Windows long paths are on. `longPathProbe(cmd)` returns stdout or throws. Any doubt is false.
 *  Not the same as the existing `probe`, which looks for the card. */
export function windowsLongPathsOn(longPathProbe) // boolean

/** null when AMD's Windows files fit, or when the check does not apply: not amd, not win32,
 *  or venvDir is null or ''. It is resolved with `path.win32.resolve`
 *  first, never `path.resolve`, which reads `C:\\…` as a relative path on Linux CI. Otherwise the sentence
 *  AMD_PATH_TOO_LONG. `longPathProbe` is only called when the folder is too long. */
export function amdPathProblem({ profile, platform, venvDir, longPathProbe }) // string | null

/** Every ROCm package the AMD installs can leave behind, for the CPU fallback. */
export const ROCM_PACKAGES // string[]

// install-torch.mjs (task 1). The third argument exists since #6319 and #6562 ({ probe, mac }); keep both and add two.
// Older releases pass no third argument. Order inside: assertMacSupported(mac), then the NVIDIA driver, then, for amd,
// throw what amdPathProblem answers.
export function planTorchPreinstall(profile, platform, { probe, mac, venvDir = process.env.SIDECAR_VENV_DIR, longPathProbe } = {})

// accelerator-profile.mjs (task 5). `venvDir` is new and optional. Older releases do not pass it.
export function resolveInstallProfile({ envOverride, stampProfile, platform, probe, venvDir = process.env.SIDECAR_VENV_DIR })

// bootstrap-venv.mjs (task 4)
export const AMD_CARD_CHECK // string: the Python snippet
```

`AMD_PATH_TOO_LONG` is a function of the length, and its text is exact:

> The folder of the voice engine runtime has a path of {n} characters. AMD's files need 76 or fewer. Move Castwright to a folder with a shorter path, or turn on long paths in Windows, then try again. The voice engine was not changed.

The last sentence is there because the Reset guard only accepts a refusal that contains it, as the Mac and NVIDIA ones do. The sentence is only used for a refusal, never for the CPU fallback.

The fallback reasons are the strings `path-too-long`, `card-unsupported` and the existing `rocm-install-failed`.

## Review Focus

1. **A working AMD runtime is lost** because a download failed, the disk was full, or Rebuild or Pinokio Reset ran with a path that is too long. Tasks 3 and 5.
2. **A Windows AMD user updates from inside v1.17 or v1.18.** It must either install the new torch or stop before pip. Task 2 runs those releases' own code.
3. **An existing AMD install that never moves**, because only the recipe changed. Task 1's overlay test, and task 6's notice.
4. **Torch installs but supports no card**, because `device-all` was lost. Task 1 checks the exact string; task 8 checks the installed packages.
5. **A machine with an old Radeon gets a voice engine that cannot speak.** Task 4.

## Task 1 — The recipe and the path check

**Files:** `accelerator-profile.mjs`, `install-torch.mjs`, `requirements/amd-rocm.txt`; tests `server/src/tts/accelerator-profile.test.ts`, `server/src/tts/install-torch-helpers.test.ts`.

**Produces:** the names above.

- [ ] Replace the expectations for the old versions in `accelerator-profile.test.ts` and `install-torch-helpers.test.ts` (search for `rocm7.2`, `2.8.0a0` and `rocm-rel-6.4.4`), and write the failing tests:
  - `installRecipe('amd', 'win32').torchPreinstall` equals `{ wheels: ['torch[device-all]==2.11.0+rocm7.14.1', 'torchaudio==2.11.0+rocm7.14.1', '--index-url', 'https://repo.amd.com/rocm/whl-multi-arch', '--timeout', '120'] }`.
  - In a container, `installRecipe('amd', 'linux').torchPreinstall` equals `{ source: 'index', url: 'https://download.pytorch.org/whl/rocm7.14', specs: ['torch==2.14.1+rocm7.14', 'torchaudio==2.11.1+rocm7.14'] }`. Outside one it is still `{ wheels: [] }` (control: passes before the change).
  - `amd-rocm.txt` contains `2.11.0+rocm7.14.1`, `2.14.1+rocm7.14` and `2.11.1+rocm7.14`. The test takes them from the recipe and does not type them again.
  - `AMD_WIN_MAX_VENV_DIR === 259 - '\\Lib\\site-packages\\'.length - AMD_WIN_LONGEST_FILE`.
  - `amdPathProblem` for amd on win32: 76 characters → null and `longPathProbe` not called; 77 with the probe answering `0x0` → the sentence with 77 in it; 77 with `0x1` → null; 77 with a probe that throws → the sentence. `nvidia` on win32 and `amd` on linux at 200 characters → null. A `venvDir` of null or `''` → null.
  - The sentence does not contain the folder.
  - `planTorchPreinstall('amd', 'win32')` with `SIDECAR_VENV_DIR` at 77 characters throws the sentence; at 76, or unset, it returns the `install` plan. `planTorchPreinstall('nvidia', 'win32')` does not throw (control). An injected `venvDir` and `longPathProbe` win over the defaults.
- [ ] Run `npm --prefix server run test -- src/tts/accelerator-profile.test.ts src/tts/install-torch-helpers.test.ts`. The new tests fail.
- [ ] Implement. The default probe runs `reg query HKLM\SYSTEM\CurrentControlSet\Control\FileSystem /v LongPathsEnabled` with `windowsHide: true` and a 5 second timeout; "on" is `0x1` in its output. `ROCM_PACKAGES` is `triton-rocm`, `rocm`, `rocm-bootstrap`, `rocm-sdk-core`, `rocm-sdk-libraries`, then `rocm-sdk-device-<id>` and `amd-torch-device-<id>` for the ids in both indexes (`gfx908 gfx90a gfx942 gfx950 gfx1010 gfx1011 gfx1012 gfx1030 gfx1031 gfx1032 gfx1033 gfx1034 gfx1035 gfx1036 gfx1100 gfx1101 gfx1102 gfx1103 gfx1150 gfx1151 gfx1152 gfx1153 gfx1200 gfx1201 gfx1250`), and `amd-torch-device-gfx11`, `-gfx110x`, `-gfx115x`, `-gfx12-0`.
- [ ] Correct the comments that become false: in `install-torch.mjs`, "ROCm wheels for amd on win32" in the header, "amd on win32 (alpha ROCm previews)", "No other profile starts a process" and "both refusals" in the JSDoc, and "The Mac or driver refusal" in the command line; in `accelerator-profile.mjs`, "triton-rocm 3.6.0 is only there" (it is 3.8.0 now); the S0.2 paragraph and the JSDoc of `installRecipe`; the notes in `amd-rocm.txt`, including "Windows AMD stays on ROCm torch 2.8, so it is inert there" (torchcodec is needed on both now). Say in `install-torch.mjs` why Windows is not an `install-index` plan (Design 4). Its command line already prints a thrown sentence without a stack (#6319).
- [ ] Update the old versions in `bootstrap-venv-helpers.test.ts` too, so this commit is green. Keep what each test proves.
- [ ] Run the three files: pass. Commit: `fix(sidecar): move AMD installs to newer ROCm builds of torch (#6340)`.

## Task 2 — In-app updates from v1.17 and v1.18

**Files:** tests only: `server/src/upgrade/apply.candidate-planner.test.ts`. If a test here needs a change in `apply.ts` to pass, stop and report it: released versions cannot be changed.

- [ ] Add tests that load the **real** planner files as the candidate (they pass at once, because task 1 did the work), with `ACCELERATOR=amd` and `process.platform` stubbed to `win32`:
  - The first pip call is `-m pip install --no-cache-dir` plus the six `wheels` entries, in order.
  - With `SIDECAR_VENV_DIR` at 77 characters and long paths off, `loadPlanner` rejects with the sentence, and `run` is never called.
  - `applyUpgrade` then ends with `phase: 'load-planner'`, the pointer unchanged, and an `errorLan` without the folder.
- [ ] Prove that they can fail: remove the throw from `planTorchPreinstall`, see the 77-character tests fail, and put it back.
- [ ] Prove it against the old releases' own code, once for `v1.17.0` and once for `v1.18.0`. Check the tag out as a detached worktree outside the repo, with junctions to `node_modules` and `server/node_modules` (delete the junctions before the worktree), point its loader at this branch, and run the same two cases with a fake `run`. Put the command and its output in the PR. Remove the worktree afterwards.
- [ ] Commit: `test(server): an in-app update installs or refuses the new AMD torch (#6340)`.

## Task 3 — Setup and updates by `bootstrap-venv.mjs`

**Files:** `bootstrap-venv.mjs`, `server/src/diagnostics/venv.ts`; tests `bootstrap-venv-helpers.test.ts`, `bootstrap-venv-coqui-update.test.ts`, `bootstrap-venv.no-real-spawn.test.ts` (in `server/src/tts/`) and the test beside `venv.ts`.

**Consumes:** `amdPathProblem`, `planTorchPreinstall`'s third argument, `ROCM_PACKAGES`.

**Produces:** `installForProfile(venvPy, profile, runPip, platform, venvDir, marker, ortLoads, { longPathProbe, keepRuntimeOnFailure = false } = {})`: the 8th argument is new, and task 4 adds `runPython` to it. `main({ runPip, runPython, ortLoads, driverProbe, macHost, longPathProbe } = {})`. `runInstall` passes the new object on.

- For `amd`, `installForProfile` asks `amdPathProblem` first and takes the CPU fallback when it answers. Only then does it call `planTorchPreinstall('amd', platform, { venvDir, longPathProbe })`. Without its own `venvDir` the planner reads `SIDECAR_VENV_DIR` and throws, and the fallback never runs. So the "Too long" test also sets `SIDECAR_VENV_DIR` to the 77-character folder. In that case it logs "AMD's files do not fit in this folder, because its path is too long. Installing for the CPU instead.", and not `AMD_PATH_TOO_LONG`.
- `main()` itself refuses an in-place update of an `amd` runtime, where it checks the NVIDIA driver ("Before anything is created or changed"), with a function `checkAmdPath` beside `checkDriver`.
- `main()` sets `keepRuntimeOnFailure` for an in-place update of an `amd` stamp. `installForProfile` then throws, and the `runInstall` wrapper prints the message and exits 1.

`sitePackagesDir` in `install-ort.mjs` finds the folder on both systems. Tests of `main()` live in `bootstrap-venv-coqui-update.test.ts` and, since #6319 and #6562, in `bootstrap-venv-helpers.test.ts`, which already mocks `execSync` and `spawnSync` and holds the `--check` tests. They stub `process.platform` and pad their folders to the length they need.

- [ ] Write the failing tests:
  - **Too long:** `installForProfile` for `amd` on `win32` with a 77-character folder and long paths off returns `cpu` and writes `{ requested: 'amd', effective: 'cpu', reason: 'path-too-long' }`. No pip call names a ROCm package or `amd-rocm.txt`: nothing was installed, so the uninstall step is skipped too.
  - **Fits:** at 76 characters the first pip call is `install --cache-dir <venv>/.pip-cache --retries 2` plus the six `wheels` entries, and the profile is `amd`. In a Linux container it is `install --cache-dir <venv>/.pip-cache --retries 2`, the two `specs`, `--index-url` with its URL, and `--timeout 120`.
  - **Retry:** torch fails twice, then works → profile `amd`, three identical calls, with waits of 15 and 60 seconds. It fails three times → profile `cpu`, reason `rocm-install-failed`, with the same two waits and none after the last failure. A first try that works waits for nothing, and a second one that works waits 15 seconds only. The fake pip creates `.pip-cache`; in both cases it is gone at the end.
  - **Clean-up:** when ROCm packages were attempted, the fallback's first call is `uninstall -y torch torchaudio` followed by every name in `ROCM_PACKAGES`.
  - **In place, too long:** `main()` on an existing `amd` runtime whose requirements changed, at 77 characters: exits 1, prints the sentence, makes no pip call, and leaves the stamp unchanged.
  - **In place, download fails:** `main()` on an existing `amd` runtime, where torch fails three times and the `torch-*.dist-info` folder is unchanged: exits 1, prints "The new AMD files could not be installed. The voice engine runtime was not changed. Check your internet connection and free disk space, then try again.", and makes no uninstall call. The stamp is unchanged and there is no marker. The same when torch works without changing the folder and the requirements step fails. When the folder changed and the requirements step then fails, it exits 1 with "The voice engine update could not be finished. The new PyTorch for your AMD card is installed, but the other packages are still the old ones. Check your internet connection and free disk space, then try again.", with no uninstall call, stamp or marker. When the torch step failed and the folder changed, or there was no torch before, the CPU fallback runs.
  - **Marker:** an install that ends as `amd` deletes an existing `.accelerator-fallback.json`.
  - **Killed install:** a runtime folder that contains `.pip-cache` can still be removed (`RUNTIME_ENTRIES`).
- [ ] Fix a fault that is there today: the `main()` tests in the last two bootstrap files leave `execSync` real, so each one starts a real PowerShell or `lspci` to look for a card. Add `execSync` to their mocks.
- [ ] Run `npm --prefix server run test -- src/tts/bootstrap-venv src/diagnostics`: the new tests fail. Implement, run again: pass.
- [ ] Correct what becomes false in this file: the `installCpuFallback` comment that says "with its triton-rocm" (it must say that every name in `ROCM_PACKAGES` goes first: `2.14.1+rocm7.14` satisfies `torch==2.14.1` in `cpu.txt`, and nothing in the CPU overlay removes the rest), "alpha previews" in the JSDoc, the log line that counts `wheels` (it would count the options as wheels), and the log line that always blames the driver.
- [ ] Commit: `fix(sidecar,server): keep a working AMD runtime when its update fails (#6340)`.

## Task 4 — The card check

**Files:** `bootstrap-venv.mjs`; test `server/src/tts/bootstrap-venv-helpers.test.ts`.

**Produces:** `AMD_CARD_CHECK`, and `runPython` as one more entry in the last argument of `installForProfile`. `runPython(venvPy, args, options)` is the function `updateCoquiPackages` already uses; `main()` passes it on. The default `runPython` throws under vitest, so every existing `amd` case in `bootstrap-venv-helpers.test.ts` that changes torch must inject one.

- [ ] Write the failing tests:
  - **Card check:** after torch and before the overlay, `runPython` runs once, with `timeout: 300000`. Exit code 0 → profile `amd`. Exit code 3 → profile `cpu`, reason `card-unsupported`, and `amd-rocm.txt` is never installed. Exit code 4 (torch does not import), or a process that could not be started (status null with an `error.code` other than `ETIMEDOUT`) → profile `cpu`, reason `rocm-install-failed`. Every other code, a crash (status null with a signal, or a status such as 3221225477) and a timeout (`error.code` is `ETIMEDOUT`) → `card-unsupported`, with no second try. The fake `runPython` returns that shape.
  - **Torch unchanged, no check:** an in-place update that leaves the `torch-*.dist-info` folder as it was never calls `runPython` (control).
  - **No torch step, no check:** `amd` on Linux outside a container never calls `runPython` (control).
- [ ] Run `npm --prefix server run test -- src/tts/bootstrap-venv-helpers.test.ts`: the new tests fail. Implement, run again: pass.
  - `AMD_CARD_CHECK` is a Python snippet. Before it imports torch it sets `TORCH_DISABLE_NATIVE_JIT` to `1` unless it is set, as `main.py` does since #6319: torch 2.14 on Linux can compile kernels at run time, and the image has no C compiler. It exits 4 when `import torch` fails, and 0 when `torch.cuda.is_available()` is false, after one `[amd-card-check]` line that says so. Then it multiplies two 64×64 tensors on each card and moves the sum to the CPU. It exits 0 as soon as one card gives a result, raises `torch.cuda.OutOfMemoryError`, or raises any error whose text contains `out of memory`; and 3 when every card failed. For a failed import, and for each card that fails for another reason than memory, it prints `[amd-card-check] <type>: <first line of the message>`. The server writes that line to its log only, never to the job, because it can hold a path.
  - `defaultRunPython` passes on only `capture` today. It must pass `timeout` too, or a hung card blocks setup for ever.
- [ ] Commit: `fix(sidecar): use the CPU when an AMD card cannot run torch (#6340)`.

## Task 5 — Rebuild, and updates after a fallback

**Files:** `bootstrap-venv.mjs`, `server/src/tts/venv-bootstrap.ts`, `accelerator-profile.mjs`, `pinokio-scripts/lib/reset-guard.js`, `scripts/verify-cache.mjs`; tests `bootstrap-venv-helpers.test.ts`, `venv-bootstrap.test.ts`, `accelerator-profile.test.ts`, `bootstrap-venv-coqui-update.test.ts` (in `server/src/tts/`), `server/src/upgrade/apply.candidate-planner.test.ts`, `pinokio-scripts/lib/reset-guard.test.js`, `scripts/tests/verify-cache.test.mjs`. `accelerator-profile.mjs` has no `.d.mts`; import it under `@ts-expect-error`, as `runtime-rebuild.ts` does.

**Consumes:** `amdPathProblem`, `checkAmdPath`, and the gate of #6319 and #6562: `bootstrap-venv.mjs --check`, which Rebuild and Pinokio Reset run before they remove anything.

**Produces:** no new option.

- After the Mac and NVIDIA checks, `--check` prints the sentence and exits 1 when the profile it resolved is `amd`, the path is too long, and the stamp in the runtime's folder names a profile other than `cpu`. It reads the stamp for this question only; the profile is still resolved without it.
- `driverRefusal` in `venv-bootstrap.ts` also accepts a line that starts with `The folder of the voice engine runtime has a path of`. Without that, Rebuild logs the refusal and goes on.
- `reset-guard.js` stops on that sentence too, and adds: "To use the CPU instead, add the line ACCELERATOR=cpu to the ENVIRONMENT file of this app (Settings, then Edit file, on its page in Pinokio), then press Reset again. Everything then runs on the CPU."
- `accelerator-profile.mjs` joins `extraFiles` of `test:pinokio` in `scripts/verify-cache.mjs`, and the matching list in `verify-cache.test.mjs`.

- [ ] Write the failing tests:
  - **Rebuild refuses:** the faked `--check` exits 1 with the sentence → the job ends in `error` with it, the runtime folder still exists, and the supervisor was not asked to stop.
  - **When `--check` refuses:** `ACCELERATOR=amd`, `win32`, 77 characters, long paths off, stamp `amd` → exit 1 with the sentence, no pip call, stamp unchanged. It exits 0 at 76 characters, with long paths on, with the stamp `cpu`, with no runtime, and with `ACCELERATOR=cpu` (controls).
  - **Reset refuses:** the sentence stops Reset with "Error: Reset stopped, nothing was removed." The existing test "refuses on the sentences the setup scripts really write" also gets the sentence from `amdPathProblem`.
  - **The rule:** with `envOverride: 'amd'`, `stampProfile: 'cpu'` and a marker for `amd` in `venvDir`, `resolveInstallProfile` returns `cpu`. It returns `amd` when the marker is missing, unreadable or for another card, or when there is no stamp. Without `envOverride` nothing changes (control).
  - **In-app update:** with `ACCELERATOR=amd`, `SIDECAR_VENV_DIR`, the stamp `cpu` and the marker `amd`, the update uses the `cpu` requirements and does not end in `needs-reinstall`. `apply.ts` itself does not change.
  - **`main()`:** the same state with unchanged requirements → exit 0, and the log says that the AMD card could not be used earlier and that Rebuild tries it again.
- [ ] Run the test files named above, and `npm run test:pinokio`: the new tests fail. Implement, run again: pass. `main()` passes its own `venvDir`. `updateAcceleratorEnv` stays as it is; the rule then exists twice, which is accepted, because the server cannot rely on `SIDECAR_VENV_DIR`.
- [ ] Correct the comments that become false: `resolveInstallProfile` now reads a file, so "pure resolver" in the header of `accelerator-profile.mjs` and "Pure precedence" in its JSDoc are wrong.
- [ ] Repeat task 2's proof for v1.17.0 and v1.18.0 with the in-app update case above.
- [ ] Commit: `fix(server,sidecar): refuse a Rebuild or Reset that would lose AMD, and update after a fallback (#6340)`.

## Task 6 — The app says why

**Files:** `server/src/tts/runtime-rebuild.ts`, `openapi.yaml`, `src/lib/api-types.ts` (generated), `src/components/venv-bootstrap.tsx`; tests `server/src/tts/runtime-rebuild.test.ts`, `src/components/venv-runtime.test.tsx`.

- [ ] Write the failing server tests: on `win32` with the stamp `amd`, `needsRebuild` is `torch` when `Lib/site-packages` holds `torch-2.8.0a0+gitfc14c65.dist-info`. It is null for `torch-2.11.0+rocm7.14.1.dist-info`, for a missing or unreadable version, for the stamps `nvidia` and `cpu`, and on `linux`. `python` wins when both apply.
- [ ] Write the failing component tests. With `needsRebuild: 'torch'` the card shows "It uses an old version of PyTorch with a known security hole." and the Rebuild button. For `wanted: 'amd'` the fallback line reads exactly:

  | Reason | Text |
  |---|---|
  | `path-too-long` | Your AMD card could not be used, because Castwright's folder path is too long for AMD's files. Running on the CPU. Move Castwright to a folder with a shorter path, or turn on long paths in Windows, then rebuild the runtime in the Model Manager. |
  | `card-unsupported` | Your AMD card could not be used, because it cannot run AMD's current files. Running on the CPU. |
  | `rocm-install-failed` | Your AMD card could not be used, because AMD's files could not be installed. Running on the CPU. Check your internet connection and free disk space, then rebuild the runtime in the Model Manager. |

  Any other reason, and any other card, keeps today's line (control).
- [ ] Run both files: the new tests fail. Add `torch` to `NeedsRebuild` and to the enum and description in `openapi.yaml`, run `npm run openapi:types`, implement, run again: pass. The sentences name the Model Manager because only that page passes `allowRebuild`.
- [ ] Check every use of `needsRebuild` (`git grep needsRebuild`): the new value must not park the engine or block setup. Add `'torch'` to the existing `it.each(['card', null])('does not park for needsRebuild %s')` in `server/src/index.test.ts`.
- [ ] Commit: `fix(server,frontend): say when an AMD runtime is outdated or unused, and why (#6340)`.

## Task 7 — Real installs on Linux

No AMD card is needed. Record commands, versions, times, sizes and the largest disk use in the Measured table. Use folders outside the repo, and remove them afterwards.

- [ ] **New install.** Build the image from the branch. Run it with `ACCELERATOR=amd` on an empty volume, and install the runtime. It must end with the stamp `amd`, torch `2.14.1+rocm7.14`, torchaudio `2.11.1+rocm7.14` and a clean `pip check`. `import torch, torchaudio, torchaudio.compliance.kaldi, qwen_tts` works. A `cpu` stamp is a failure. The first real Linux install (2026-12-29) fell back to the CPU because the image lacked `libatomic1`; fixed on this branch.
- [ ] **The fallback cleans up.** Make the overlay step fail after a real ROCm install. `pip list` then shows no `rocm` package, and the runtime works on the CPU.
- [ ] **BLK102.** Run its recipe: `ACCELERATOR=amd` with an unreachable package index. Record the result.
- [ ] **Coqui.** Install it through the app in the container. It must not change torch.
- [ ] **The card check itself.** Run `AMD_CARD_CHECK` with this PC's normal NVIDIA environment: it exits 0. Change the calculation so that it raises an error: it exits 3.
- [ ] Commit the table: `docs(docs): plan 314, measured AMD installs on Linux (#6340)`.

## Task 8 — Real installs on Windows

**The owner must agree a time before any step of this task.** This PC has a Radeon 780M. A stopped run can hang it until a reboot, and a reboot stops everything else on the PC. Set `ACCELERATOR=amd` for all steps, because the PC also has NVIDIA cards. In every step except the last, set `HIP_VISIBLE_DEVICES=-1`, so that nothing runs on the chip. Record the same figures as in task 7.

- [ ] **First: is the chip really hidden?** Install the six `wheels` entries with plain pip in a throwaway environment, without `bootstrap-venv.mjs`, because that runs the card check. Use the exact command of the old releases (`pip install --no-cache-dir …`, one attempt) and record whether it finished. With the variable set, `torch.cuda.device_count()` must print 0. AMD does not document `-1`. If it prints 1, stop here.
- [ ] **New install.** Run `bootstrap-venv.mjs` with `SIDECAR_VENV_DIR` at a short path. It ends with the stamp `amd`, torch `2.11.0+rocm7.14.1`, a clean `pip check` and the same imports as in task 7. `pip list` shows `amd-torch-device-gfx1201` and `rocm-sdk-device-gfx1201`.
- [ ] **Existing install.** Install with `main`'s recipe (torch 2.8), then run this branch's `bootstrap-venv.mjs` over it. It ends the same way.
- [ ] **The fallback cleans up.** Make the overlay step fail. `pip list` then shows no `rocm` and no `amd-torch` package.
- [ ] **Too long.** The same at 77 characters: a working CPU install, the marker's reason is `path-too-long`, and no ROCm package was downloaded.
- [ ] **Long paths.** Only if the owner agrees to turn on Windows long paths: install at 100 characters and import torch. If this is not run, the documents say that long paths "should" work, and it becomes an acceptance row.
- [x] **The app on the Radeon 780M**, without `HIP_VISIBLE_DEVICES`. Never stop a run on it early: closing the app force-kills the voice engine, so wait until the chapter is finished and the engine is idle. The card check exits 0, the app starts with `ACCELERATOR=amd` and reports the AMD card, a VoiceDesign voice can be made, and one short chapter renders on the card.
- [ ] Any step that was not run before the merge becomes an acceptance row in task 9.
- [ ] Commit the table: `docs(docs): plan 314, measured AMD installs on Windows (#6340)`.

## Task 9 — Documents

**Files:** `INSTALL.md`, `docs/wiki/Installing-Castwright.md`, `docs/wiki/Troubleshooting.md`, `docs/testing/ort-marker-onbox-acceptance.md`, `docs/features/307-docker-lean-image.md`, `server/tts-sidecar/scripts/install-coqui.mjs` (one comment), `server/tts-sidecar/README.md`, `docs/testing/onbox-acceptance-register.md` and its live view, `docs/release-notes-next.md`, `RELEASE_NOTES.md`, `docs/features/INDEX.md`, this file.

- [ ] INSTALL.md, the wiki copy and the sidecar README: the new versions and sources; the cards and drivers from the Measured table, with a link to AMD's matrix; Vega, Radeon VII and the graphics in older Ryzen chips run on the CPU; RX 6000 cards are not on AMD's list, but their files are included, so they may work; AMD lists only Windows 11 25H2, so older Windows versions may not work; an older driver may still work, as it did here; the Windows path limit (51 characters for a git install or a plain folder, 71 for a versioned one) and how to turn on long paths. Keep "experimental", and say "tried on a built-in Radeon 780M, not on a separate AMD card". If task 8's app step was not run, say that only the speech model was tried on it, not the app.
- [ ] INSTALL.md's troubleshooting section and `Troubleshooting.md` tell AMD users on the CPU to update the driver, and to delete the runtime folder. Add the other two causes: a long folder path, and a card without ROCm files. Also say: if speech hangs on a built-in Radeon and stays hung, restart the PC.
- [ ] The disk table in INSTALL.md and the wiki copy: use the peaks that tasks 7 and 8 measured. Name the space a Windows AMD install needs too: today only the Docker table has an AMD figure, and INSTALL.md asks for about 6 GB. The temporary cache holds a second copy of every download until the install ends.
- [ ] Replace "preview wheels" and "alpha" for AMD in INSTALL.md, `Installing-Castwright.md` and the sidecar README.
- [ ] Correct the comment in `install-coqui.mjs` that says "ROCm-2.8 profile", and the lines in plan 307 that name `2.11.0+rocm7.2` or the old uninstall list.
- [ ] INSTALL.md and the wiki copy: on a machine with two Radeon devices the app takes the first one, so the user may have to choose the device.
- [ ] Correct the size sentences only if tasks 7 and 8 measured something else: `src/components/venv-runtime.ts`, `server/src/routes/setup-diagnosis.ts`, `src/lib/api.ts`, INSTALL.md.
- [ ] Register: this PC has a Radeon 780M, so correct every row that says it has no AMD hardware.
  - BLK101 stays blocked. It keeps only the app detecting an AMD card by itself.
  - BLK102 needs only `ACCELERATOR=amd` and an unreachable package index. Task 7 runs it: record the result. Correct section 7 of `ort-marker-onbox-acceptance.md` too.
  - BLK106 stays blocked unless the 780M can show what it asks for; correct its reason.
  - BLK111 (Transformers 5 on an AMD card, newer than this plan) says "no machine with an AMD card" and "nothing has run on an AMD card". Correct both: this PC has a built-in Radeon 780M and no separate AMD card. Its Install bullet is met when task 8's new install ends with `qwen-tts-hf` and Transformers 5. Its Speech bullet keeps Coqui, and keeps Qwen unless task 8's app step was run.
  - BLK109's Setup line also says that this PC has no AMD hardware. It stays blocked: it needs a native Linux host.
  - Each step of task 8 is recorded as run, or becomes an owed row in the group for this PC.
- [ ] Register: BLK109 names `2.11.0+rocm7.2`; change it to the new pair. Add one Blocked row for a separate card on Windows (take the ID from the group's `next-id` marker): on Windows 11 with a Radeon RX 7000 or 9000, setup ends with the stamp `amd`, Qwen speaks on the card, and a VoiceDesign voice can be made. Update the live view, run `npm run register:build` and `npm run check:onbox-register`, and follow `docs/testing/onbox-acceptance-register-publishing.md`.
- [ ] Release notes, both files. Say:
  - which versions Windows moves to, and that it closes the high-severity hole. Do not say that Linux "moved": no release had it.
  - who must act: Windows AMD users on a git checkout, or updating from v1.16 or older, must rebuild the runtime in the Model Manager. The Model Manager shows them a notice. Users whose in-app update is refused because of the folder path keep the hole until they move the folder. So must anyone whose voice engine stops speaking after the update.
  - which cards run on the CPU, the driver and Windows version AMD asks for, and the Windows path limit.
  - that on some PCs with built-in Radeon graphics, stopping the app while it is speaking may leave the graphics chip hung until a restart (seen once by AMD, not by us).
  - that Windows still has one low-severity torch issue, which AMD has no build for yet.
  - that **we have not tested this on a separate AMD card**, only on a built-in Radeon 780M. If task 8's app step was not run, say that only the speech model was tried there, not the app.
- [ ] Commit: `docs(docs): AMD torch versions, cards and path limit (#6340)`.

## Task 10 — Verify and open the PR

- [ ] `npm run verify:fast:branch`, and `npm run check:cycles`.
- [ ] PR title `fix(sidecar,server,frontend): move AMD installs to newer ROCm builds of torch (#6340)`, body with `Closes #6340`, the v1.17 and v1.18 output of tasks 2 and 5, and the Measured table. Then the `pr-review-gate` pass.
- [ ] Watch item, in the PR body and as a comment on #893: AMD on Windows reaches torch 2.13 when `repo.amd.com/rocm/whl-multi-arch` has a Python 3.12 Windows build of it **and** a torchaudio that accepts it.

## Out of scope

- AMD on Linux outside a container. It has no ROCm install today.
- Installing only the files for the card in the machine. It would save about 5 GB and allow longer paths on RX 6000 and 7000 cards, but it needs reliable card detection, which we cannot test.
- Kokoro on an AMD GPU (#819) and testing on a separate card (#1335).

## Ship notes

(Filled in when the status becomes `stable`.)
