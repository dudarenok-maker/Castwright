---
status: active
shipped: null
owner: null
---

# AMD installs move to newer ROCm builds of torch (#6340)

> Status: active (design; not implemented)
> Key files: `server/tts-sidecar/scripts/accelerator-profile.mjs`, `install-torch.mjs`, `bootstrap-venv.mjs`, `server/tts-sidecar/requirements/amd-rocm.txt`, `src/components/venv-bootstrap.tsx`
> URL surface: first-run setup (Voice) and Admin → Model Manager, one sentence
> OpenAPI ops: none

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development, one task at a time.

**Goal:** AMD installs get torch builds without the known high-severity hole, and an install that cannot take them says why.

**Architecture:** Two version pins change in the install recipe. Windows needs a check first, because AMD's new files have very long paths. The recipe is also run by older releases during an in-app update, so its shape cannot change.

**Spec:** issue [#6340](https://github.com/dudarenok-maker/Castwright/issues/6340) and the owner decisions below.

**Starts when:** #6319 has merged. It changes the same files. Rebase first, then re-read every line number and quoted string here.

## The problem

| AMD install | Today | Moves to | Source |
|---|---|---|---|
| Linux container | torch and torchaudio 2.11.0, `rocm7.2` | torch 2.14.1 + torchaudio 2.11.1, `rocm7.14` | `https://download.pytorch.org/whl/rocm7.14` |
| Windows | torch 2.8 and torchaudio 2.6 previews, ROCm 6.4.4 | torch 2.11.0 + torchaudio 2.11.0, `rocm7.14.1` | `https://repo.amd.com/rocm/whl-multi-arch` |

- GHSA-63cw-57p8-fm3p (**high**: a malicious model file can run code) is fixed in torch 2.10. Windows AMD has it today.
- GHSA-rrmf-rvhw-rf47 (low) is fixed in 2.13. Linux gets that fix. Windows does not: AMD's newest Windows build for Python 3.12 is 2.12.0, and it has no matching torchaudio.
- Dependabot does not see any of this, because `amd-rocm.txt` pins no torch.

## Owner decisions (2026-12-26)

1. **Windows goes to 2.11.0, with a path check.** If the folder path is too long, say so and suggest a shorter folder or Windows long paths.
2. **Older Vega cards are dropped** (RX Vega 56/64, Radeon VII). ROCm 7.14 has no files for them. They run on the CPU, and the docs say so.
3. **It ships in v1.19.0.** We have no AMD card. That does not block the merge, but the release notes must say it is untested on one.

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
| Real Windows install in a throwaway environment | TRIAL-PENDING |
| Real install at and just past the path limit | `rocm-sdk-device-gfx1200` installs with the environment at 76 characters. At 77, pip stops with `[Errno 2] No such file or directory` and leaves a half-written folder behind. Long paths were off. The error names the full folder path. |

## Design

1. **The path limit.** Windows allows 259 characters. `\Lib\site-packages\` is 19 and the longest file is 164, so the environment's own folder may be at most **76** characters. In a git install (`…\server\tts-sidecar\.venv`, 25 characters) the Castwright folder may be 51. In a versioned install (`…\venv`, 5 characters) it may be 71. The check always uses the environment's folder, never the Castwright folder.
2. **Windows long paths lift the limit.** Read `LongPathsEnabled` with `reg query`, and only when the folder is too long. An answer that cannot be read counts as "off".
3. **What happens when the path is too long:**
   - *New install or Rebuild:* install for the CPU, as every other AMD failure does, with the reason `path-too-long`. Setup is never blocked.
   - *Update of an existing AMD environment by this release:* stop before the first pip call and say why. The working install stays as it is.
   - *In-app update run by an older release (v1.18):* it cannot do the check, but it runs our planner before any pip call, in a process where `launch.mjs` has set `SIDECAR_VENV_DIR`. The planner throws there, and the update stops with nothing changed.
4. **Windows stays an `install` plan with a `wheels` list.** The list becomes pip arguments: the two requirements, then `--index-url` and the URL. v1.18 passes that list to pip unchanged. An `install-index` plan would be the natural shape, but v1.18 ignores the plan's own `specs`, reads the pins from `amd-rocm.txt`, finds none, and refuses the update.
5. **`amd-rocm.txt` must change too.** An existing install only updates when the text of its requirements file changes. The versions are not in that file, so its comment names them, and a test ties the two together.
6. **The CPU fallback removes the new packages.** ROCm now arrives as about 50 separate packages (over 10 GB). Uninstalling only torch would leave them under a `cpu` stamp.

## Global constraints

1. `planTorchPreinstall(profile, platform)` keeps its name, arguments, actions and fields. Older releases call it (`server/src/upgrade/candidate-planner.ts`). It may throw; they treat that as a refusal.
2. `accelerator-profile.mjs` and `install-torch.mjs` import only `node:` builtins and files under `server/tts-sidecar/scripts` and `scripts/lib`. No file read or lazy import when a function runs.
3. Nothing changes for `nvidia`, `cpu` and `apple`, or for AMD on Linux outside a container.
4. Tests never run a real pip, Python or `reg`. Inject them.
5. No folder path in a message a paired device can read. The setup job's error text reaches the browser, so the sentences below give a length, not a path.
6. The versions in this plan are exact. A newer build needs the Measured table done again.

## Names used by several tasks

```js
// server/tts-sidecar/scripts/accelerator-profile.mjs (task 1)
export const AMD_WIN_LONGEST_FILE = 164;
export const AMD_WIN_MAX_VENV_DIR = 76; // 259 - '\\Lib\\site-packages\\'.length - AMD_WIN_LONGEST_FILE

/** True when Windows long paths are on. `probe(cmd)` returns stdout or throws. Any doubt is false. */
export function windowsLongPathsOn(probe) // boolean

/** null when AMD's Windows files fit, or when the check does not apply (not amd, not win32).
 *  Otherwise the sentence AMD_PATH_TOO_LONG. `probe` is only called when the folder is too long. */
export function amdPathProblem({ profile, platform, venvDir, probe }) // string | null

/** Every ROCm package the AMD installs can leave behind, for the CPU fallback. */
export const ROCM_PACKAGES // string[]
```

`AMD_PATH_TOO_LONG` is a function of the length, and its text is exact:

> The folder of the voice engine runtime has a path of {n} characters. AMD's files need 76 or fewer. Move Castwright to a folder with a shorter path, or turn on long paths in Windows, then try again.

The fallback reason is the string `path-too-long`.

## Review Focus

1. **A Windows AMD user on v1.18 updates from inside the app.** It must either install the new torch or stop before pip. Task 3 runs v1.18's own code path.
2. **An existing AMD install that never moves**, because only the recipe changed. Task 1's overlay test.
3. **Torch installs but supports no card**, because `device-all` was lost. Task 1 checks the exact string; task 5 checks the installed packages.
4. **The path is too long and the user presses Rebuild on a working AMD install.** They lose the GPU, so the app must say why. Tasks 2 and 4.
5. **A failed install fills the disk** with leftover ROCm packages. Task 2.

## Task 1 — The recipe and the path check

**Files:** `accelerator-profile.mjs`, `install-torch.mjs`, `requirements/amd-rocm.txt`; tests `server/src/tts/accelerator-profile.test.ts`, `server/src/tts/install-torch-helpers.test.ts`.

**Produces:** the names above.

- [ ] Write the failing tests:
  - `installRecipe('amd', 'win32').torchPreinstall` equals `{ wheels: ['torch[device-all]==2.11.0+rocm7.14.1', 'torchaudio==2.11.0+rocm7.14.1', '--index-url', 'https://repo.amd.com/rocm/whl-multi-arch'] }`.
  - In a container, `installRecipe('amd', 'linux').torchPreinstall` equals `{ source: 'index', url: 'https://download.pytorch.org/whl/rocm7.14', specs: ['torch==2.14.1+rocm7.14', 'torchaudio==2.11.1+rocm7.14'] }`. Outside one it is still `{ wheels: [] }`.
  - `amd-rocm.txt` contains each of the four version strings `2.11.0+rocm7.14.1`, `2.14.1+rocm7.14`, `2.11.1+rocm7.14`, `rocm7.14.1`, taken from the recipe and not typed again.
  - `AMD_WIN_MAX_VENV_DIR === 259 - '\\Lib\\site-packages\\'.length - AMD_WIN_LONGEST_FILE`.
  - `amdPathProblem` for amd on win32: 76 characters → null and `probe` not called; 77 with the probe answering `0x0` → the sentence with 77 in it; 77 with `0x1` → null; 77 with a probe that throws → the sentence. `nvidia` on win32 and `amd` on linux at 200 characters → null.
  - The sentence does not contain the folder.
  - `planTorchPreinstall('amd', 'win32')` with `SIDECAR_VENV_DIR` at 77 characters throws the sentence; at 76, or unset, it returns the `install` plan. `planTorchPreinstall('nvidia', 'win32')` never throws. Stub the registry through a mock of `node:child_process`, as Global constraint 4 asks.
- [ ] Run `npm --prefix server run test -- src/tts/accelerator-profile.test.ts src/tts/install-torch-helpers.test.ts`. The new tests fail.
- [ ] Implement. The default probe runs `reg query HKLM\SYSTEM\CurrentControlSet\Control\FileSystem /v LongPathsEnabled` with `windowsHide: true` and a 5 second timeout; "on" is `0x1` in its output. `ROCM_PACKAGES` is `triton-rocm`, `rocm`, `rocm-bootstrap`, `rocm-sdk-core`, `rocm-sdk-libraries`, then `rocm-sdk-device-<id>` and `amd-torch-device-<id>` for the ids in both indexes (`gfx908 gfx90a gfx942 gfx950 gfx1010 gfx1011 gfx1012 gfx1030 gfx1031 gfx1032 gfx1033 gfx1034 gfx1035 gfx1036 gfx1100 gfx1101 gfx1102 gfx1103 gfx1150 gfx1151 gfx1152 gfx1153 gfx1200 gfx1201 gfx1250`), and `amd-torch-device-gfx11`, `-gfx110x`, `-gfx115x`, `-gfx12-0`.
- [ ] Correct the comments that become false: "AMD: from explicit `{wheels:[…]}` (alpha ROCm previews)" and "ROCm wheels for amd on win32" in `install-torch.mjs`; the S0.2 paragraph and the JSDoc of `installRecipe`; the notes in `amd-rocm.txt`, including "Windows AMD stays on ROCm torch 2.8, so it is inert there" (torchcodec is needed on both now). Say in `install-torch.mjs` why Windows is not an `install-index` plan (Design 4).
- [ ] Run the two files again: pass. Commit: `fix(sidecar): move AMD installs to newer ROCm builds of torch (#6340)`.

## Task 2 — Setup, Rebuild and update

**Files:** `bootstrap-venv.mjs`; test `server/src/tts/bootstrap-venv-helpers.test.ts`.

**Consumes:** `amdPathProblem`, `ROCM_PACKAGES`.

- [ ] Write the failing tests:
  - `installForProfile('/py', 'amd', run, 'win32', <77-character folder>)` with long paths off returns `cpu`, never asks for `rocm` or `amd-rocm.txt`, and writes `{ requested: 'amd', effective: 'cpu', reason: 'path-too-long' }`. The path is checked before `planTorchPreinstall`, which would throw.
  - At 76 characters the first pip call is `install --no-cache-dir torch[device-all]==2.11.0+rocm7.14.1 torchaudio==2.11.0+rocm7.14.1 --index-url https://repo.amd.com/rocm/whl-multi-arch`, and the profile is `amd`.
  - `main()` on an existing `amd` environment whose requirements changed, at 77 characters: exits 1, prints the sentence, makes no pip call, and leaves the stamp unchanged.
  - The fallback's uninstall call is `uninstall -y torch torchaudio` followed by every name in `ROCM_PACKAGES`.
- [ ] Update the existing tests that name `torch-2.8.0a0`, `rocm7.2`, or the old uninstall line. Keep what each one proves.
- [ ] Run `npm --prefix server run test -- src/tts/bootstrap-venv-helpers.test.ts`: the new tests fail. Implement. `installForProfile` gets one more optional parameter, the long-path probe, after its last one (#6170 adds `ortLoads`; keep that one's position). Run again: pass.
- [ ] Commit: `fix(sidecar): check the folder path before an AMD install (#6340)`.

## Task 3 — In-app updates

**Files:** tests only: `server/src/upgrade/apply.candidate-planner.test.ts`. If a test here needs a change in `apply.ts` to pass, stop and report it: v1.18 cannot be changed.

- [ ] Add tests that load the **real** planner files as the candidate, with `ACCELERATOR=amd` and `process.platform` stubbed to `win32`:
  - The first pip call is `-m pip install --no-cache-dir` plus the four `wheels` entries, in order.
  - With `SIDECAR_VENV_DIR` at 77 characters and long paths off, `loadPlanner` rejects with the sentence, and `run` is never called.
  - `applyUpgrade` then ends with `phase: 'load-planner'`, the pointer unchanged, and an `errorLan` without the folder.
- [ ] Prove it against v1.18's own code. Extract `server/src/upgrade` and what it imports from the `v1.18.0` tag into a throwaway folder outside the repo, point its loader at this branch, and run the same two cases with a fake `run`. Put the command and its output in the PR. Do not commit the copy.
- [ ] Commit: `test(server): an in-app update installs or refuses the new AMD torch (#6340)`.

## Task 4 — The app says why

**Files:** `src/components/venv-bootstrap.tsx`; test `src/components/venv-bootstrap.test.tsx`.

- [ ] Write the failing test: with `fallback: { wanted: 'amd', reason: 'path-too-long' }` the note reads exactly:

  > Your AMD card could not be used, because the path of the Castwright folder is too long for AMD's files. Running on the CPU. Move Castwright to a folder with a shorter path, or turn on long paths in Windows, then rebuild the runtime in the Model Manager.

  With `reason: 'rocm-install-failed'` the note is unchanged.
- [ ] Run `npm run test -- src/components/venv-bootstrap.test.tsx`: it fails. Implement, run again: pass.
  The sentence names the Model Manager because only that page passes `allowRebuild`; the setup wizard shows no Rebuild button here.
- [ ] Commit: `fix(frontend): say when a long folder path keeps an AMD card unused (#6340)`.

## Task 5 — Real installs

No AMD card is needed. Record commands, versions, times and sizes in the Measured table. Use folders outside the repo, and remove them afterwards.

- [ ] **Linux.** Build the image from the branch. Run it with `ACCELERATOR=amd` on an empty volume, and install the runtime. It must end with the stamp `amd`, torch `2.14.1+rocm7.14`, torchaudio `2.11.1+rocm7.14` and a clean `pip check`. `import torch, torchaudio, torchaudio.compliance.kaldi, qwen_tts` works. A `cpu` stamp is a failure.
- [ ] **Linux, existing install.** Start the v1.18.0 image or `main` with `ACCELERATOR=amd`, install, then start the new image on the same volume. The runtime updates and ends as above.
- [ ] **Windows.** Run `bootstrap-venv.mjs` with `ACCELERATOR=amd` and `SIDECAR_VENV_DIR` at a short path. Same checks, with torch `2.11.0+rocm7.14.1`. `pip list` shows `amd-torch-device-gfx1201` and `rocm-sdk-device-gfx1201`.
- [ ] **Windows, too long.** The same at 77 characters: a working CPU install, the marker's reason is `path-too-long`, and no ROCm package was downloaded.
- [ ] **The fallback cleans up.** Make the overlay step fail after a real Linux ROCm install. `pip list` then shows no `rocm` package, and the runtime works on the CPU.
- [ ] **Coqui.** Install it through the app in the Linux container. It must not change torch.
- [ ] Commit the table: `docs(docs): plan 314, measured AMD installs (#6340)`.

## Task 6 — Documents

**Files:** `INSTALL.md`, `docs/wiki/Installing-Castwright.md`, `server/tts-sidecar/README.md`, `docs/testing/onbox-acceptance-register.md` and its live view, `docs/release-notes-next.md`, `RELEASE_NOTES.md`, `docs/features/INDEX.md`, this file.

- [ ] INSTALL.md, the wiki copy and the sidecar README: the new versions and sources; the cards and drivers from the Measured table, with a link to AMD's matrix; Vega and Radeon VII run on the CPU; the Windows path limit (51 characters for a git install, 71 for a versioned one) and how to turn on long paths. Keep "experimental" and "not tried on an AMD card yet".
- [ ] Correct the size sentences only if task 5 measured something else: `src/components/venv-runtime.ts`, `server/src/routes/setup-diagnosis.ts`, `src/lib/api.ts`, INSTALL.md.
- [ ] Register: BLK109 names `2.11.0+rocm7.2`; change it to the new pair. Add one Blocked row for Windows (take the ID from the group's `next-id` marker): on Windows 11 with a Radeon RX 7000 or 9000, setup ends with the stamp `amd`, Qwen speaks on the card, and a VoiceDesign voice can be made. Update the live view, run `npm run register:build` and `npm run check:onbox-register`, and follow `docs/testing/onbox-acceptance-register-publishing.md`.
- [ ] Release notes, both files. Say: what moved, which cards are no longer used, the Windows path limit, that AMD on Windows still has one low-severity torch issue that AMD has no build for yet, and that **we have not tested this on an AMD card**.
- [ ] Commit: `docs(docs): AMD torch versions, cards and path limit (#6340)`.

## Task 7 — Verify and open the PR

- [ ] `npm run verify:fast:branch`, and `npm run check:cycles`.
- [ ] PR title `fix(sidecar,server,frontend): move AMD installs to newer ROCm builds of torch (#6340)`, body with `Closes #6340`, task 3's v1.18 output and task 5's table. Then the `pr-review-gate` pass.
- [ ] Watch item, in the PR body and as a comment on #893: AMD on Windows reaches torch 2.13 when `repo.amd.com/rocm/whl-multi-arch` has a Python 3.12 Windows build of it **and** a torchaudio that accepts it.

## Out of scope

- AMD on Linux outside a container. It has no ROCm install today.
- Installing only the files for the card in the machine. It would save about 5 GB and allow longer paths on RX 6000 and 7000 cards, but it needs reliable card detection, which we cannot test.
- Kokoro on an AMD GPU (#819) and testing on a real card (#1335).

## Ship notes

(Filled in when the status becomes `stable`.)
