---
status: active
issue: 433
depends-on: 306
---

# 307 - Lean Docker image, everything else installed on first load (ops-2, #433)

**Goal:** the published image holds only what starts the app and opens the setup wizard. ffmpeg, the voice engine runtime, voices and the analysis model are downloaded when the user chooses them, and stay on the user's disk.

**Owner decisions, 2026-12-23.** The 16 GB image of plan 306 is rejected. The image must be lean and pull things as people use them. The wizard installs them on first load, its required checks cover them, and install steps may be added. The runtime comes in an NVIDIA, AMD (ROCm) or CPU version to match the machine.

This plan changes the branch of PR #6153 before it merges. It **replaces decision D4 of plan 306** (runtime baked into the image), its constraint that nothing under `server/tts-sidecar/**` changes, and the 2026-06-12 "decision Z" comment on #433. All other decisions of plan 306 stand.

## Measured (2026-12-23, Docker Desktop, RTX 4070 Laptop 8 GB, prototype of L1 and L2 on head `cbe6f080`)

| Check | Result |
|---|---|
| Image | 143 MB to download, 439 MB unpacked. Plan 306: 5.24 GB and about 10.6 GB. |
| First start, empty volumes | Healthy; the wizard is served; all four required checks fail, as they should. |
| NVIDIA runtime through `POST /api/setup/venv/bootstrap` | 952 s; 8.2 GB (9.1 GB with Coqui); torch 2.11.0+cu128 sees the GPU. |
| CPU runtime, torch from `whl/cpu` | 147 s; 1.7 GB; `pip check` clean. Speech not tried. |
| AMD runtime as task 1 words it, with the version list (L3) | 578 s; 16 GB; stays at `2.11.0+rocm7.2` (the version of that day; [plan 314](314-amd-rocm-torch.md) moved it to `2.14.1+rocm7.14`); `pip check` clean; imports. Running it again downloads nothing. No AMD card here, so no speech. |
| AMD fallback as task 1 words it | Ends with `2.11.0+cpu`, 2.1 GB, `pip check` clean. |
| NVIDIA runtime with the version list, then the Coqui, Qwen and Whisper packages | 616 s for the runtime; 9.0 GB in all; torch still `+cu128` and sees the GPU; every version equals the list; all import. |
| Kokoro, Qwen, Coqui through the app | All install. Kokoro speaks. Qwen reports `ready`; Coqui installs. Those two have not spoken in this layout yet. |
| New container on the same volume | Runtime and models kept; Kokoro speaks with no download. |
| The pinned ffmpeg (L9) | Checksum matches. 48.8 MB to download, 215 MB on disk. Encodes MP3, AAC and Opus with `loudnorm` through a launcher that sets `LD_LIBRARY_PATH`; plain links do not work. |

**Defects the prototype showed, all fixed below:**
1. After the runtime install the voice engine stays down: the supervisor gave up while the runtime was missing, and Kokoro's install is refused with "gave up restarting".
2. Container killed during the runtime install: the app says "Already installed." and `bootstrap-venv.mjs` exits 1 telling the user to delete the folder by hand.
3. `lspci` is not in the image, so detection always answers `cpu`, on a GPU machine too.
4. On Linux, `ACCELERATOR=cpu` and `=amd` both get PyPI's CUDA build of torch.

## Decisions

| # | Decision | Why |
|---|---|---|
| L1 | **The image has no ffmpeg and no Python environment.** Runtime packages: `ca-certificates curl libatomic1 libgomp1 lsof mkcert procps python3.12 python3.12-venv tini xz-utils`. The build stage deletes `*.map`, `*.d.ts`, `*.d.mts`, `*.d.cts` under `/app` and `*.test.*` under `/app/server/dist`. | ffmpeg's Ubuntu package brings LLVM and graphics drivers. Python stays because it builds the runtime. AMD's torch needs `libatomic1` to load (#6340). |
| L2 | **The runtime lives in `/data/venv`, ffmpeg in `/data/ffmpeg` with launchers in `/data/bin`.** Image `ENV`: `SIDECAR_VENV_DIR=/data/venv`, `PIP_NO_CACHE_DIR=1`, `PIP_CONSTRAINT=/app/docker/constraints.txt`. `/data/bin` is first on the app's `PATH` only, added by the entrypoint after it drops privileges: the app user owns `/data`, so nothing there may be run or read by root (the health check uses `curl -q`, the entrypoint makes folders as the app user, and `HOME=/data` is set by the entrypoint for the app's commands only, not in the image `ENV`). | Every installer and the launcher already honour `SIDECAR_VENV_DIR`, and all ffmpeg calls use `PATH`. |
| L3 | **A tested list of exact package versions ships in the image** as `docker/constraints.txt`. It leaves out torch, torchaudio, triton, `nvidia-*` and `cuda-*`, which differ per card and are pinned by the overlays, the planners or torch itself. It counts as a requirement: a changed list triggers L7. | The requirements are ranges. A baked image froze the tested set; without this, two users of one image get different sets over time. |
| L4 | **The runtime is `absent`, `unfinished` or `complete`.** Unfinished: the folder exists without `.venv-stamp.json`. It counts as missing, and the next install removes the folder first. Outside a container the rule also needs the core package (`fastapi`) to be missing, because old installs have no stamp. | The stamp is written last. This cures defect 2 without touching a working old install. |
| L5 | **In a container the card is detected by what Docker passed in:** `nvidia-smi -L` succeeds means nvidia; else `/dev/kfd` exists means amd; else cpu. | `lspci` lists the host's cards whether or not the container may use them, and none under WSL. |
| L6 | **Nothing large is downloaded or deleted without a click, except the update in L7.** If the detected or chosen card no longer matches the installed runtime, the wizard and Model Manager say so and offer **Rebuild**. | Adding a card later must be possible. A rebuild costs gigabytes. |
| L7 | **An image with changed requirements updates the runtime by itself at start,** from inside the running app, with progress shown and the voice engine held down. If it fails, the voice engine starts on the old runtime and the app offers a retry. A changed Python version needs **Rebuild**. | The in-app updater, which does this elsewhere, is off in a container. Doing it in the entrypoint would hide the progress, fail the health check, and loop under `restart: unless-stopped`. |
| L8 | **The voice engine is parked while its runtime is missing or being worked on, and starts by itself afterwards.** "Parked" is a new, explicit supervisor state (task 3). Applies everywhere, not only in a container. | Cures defect 1. The existing hold refuses a voice engine that never started or gave up, which is exactly when an install or rebuild is needed. |
| L9 | **ffmpeg is installed by a button in the Audio assembly step, in a container only.** Pinned URL and SHA-256: BtbN `autobuild-2026-11-30-12-45`, `ffmpeg-n8.1.3-1018-g945159fc5b-linux64-lgpl-shared-8.1.tar.xz`, 48,784,172 bytes, `179ac9ed630bb93420b17fd21a4c790cf32e10e6a171ea40decff096d103f727`. | Outside a container the OS package manager is right, and stays. The LGPL build has every encoder the app uses. |
| L10 | **Ollama is a compose profile,** started with `COMPOSE_PROFILES=ollama`. `OLLAMA_URL` can be set from `.env`, and `host.docker.internal` reaches the host. | People with Gemini, another server or their own Ollama should not download it. |
| L11 | **AMD has its own file, `docker-compose.amd.yml`:** `/dev/kfd` and `/dev/dri` passed in, no NVIDIA reservation, `ollama/ollama:rocm`. The entrypoint keeps the groups that own those devices. **Experimental.** | The app runs as `PUID` with groups cleared, and those devices belong to `video` and `render`. |
| L12 | **Size budget in CI:** the build fails above 600 MB unpacked. | So the image cannot quietly grow back. |
| L13 | **Compose files are release assets, uploaded only after the image is pushed,** and the docs download them from `releases/latest/download/`. | A file on `main` can be newer than the published image, and the image is built after the release is published. |

ffmpeg's publisher keeps month-end builds for about two years. If the file is gone, the button fails with the command to use instead (L9 task), and the release smoke test fails before a new image is published.

## Global constraints

- Branch `feat/ops-433-docker-image`, PR #6153, which stays a **draft** until the final review.
- **Outside a container** behaviour changes only in: L8; L4's narrower rule; the Linux `cpu` torch source. No ROCm, no `needsRebuild: 'card'`, no automatic update there.
- `accelerator-profile.mjs`, `install-torch.mjs` and `venv-migration.mjs` are a cross-release API with a frozen import graph: read their headers. Keep function names, existing arguments and `action` values; new arguments are optional and last.
- Every task leaves the `docker` CI leg green. Until task 11 the image still has its runtime baked in and stamped, so tasks 1 to 10 must work with that too.
- Changes under `server/tts-sidecar/**` make the push run about 7 minutes of pytest: push detached.
- New routes, response fields, causes and action kinds go in `openapi.yaml` in the same commit, then `npm run openapi:types`. No raw error text in a 5xx body (`raw-error-body.guard.test.ts`).
- Child processes: `windowsHide: true`, and defaults wrapped in `refuseUnderVitest`.
- "In a container" always means `process.env.CASTWRIGHT_CONTAINER === '1'`.

## Task 1 - The right runtime for the card

- `accelerator-profile.mjs`:
  - `detectVendor`: in a container apply L5 through injectable seams (the existing `probe` for `nvidia-smi -L`, a new optional `exists` for `/dev/kfd`). Otherwise unchanged.
  - `installRecipe('cpu', 'linux')`: `torchPreinstall: { source: 'index', url: 'https://download.pytorch.org/whl/cpu' }`. Darwin, win32 and `apple` unchanged.
  - `installRecipe('amd', 'linux')` **in a container only**: `{ source: 'index', url: 'https://download.pytorch.org/whl/rocm7.14', specs: ['torch==2.14.1+rocm7.14', 'torchaudio==2.11.1+rocm7.14'] }` (versions since [plan 314](314-amd-rocm-torch.md)). The index is needed, not wheel URLs: AMD's `triton-rocm` is only there, not on PyPI. Native Linux keeps the empty list and still plans `skip`.
- `planTorchPreinstall` passes `specs` through when present. `installForProfile` handles `install-index` on the amd path too, taking `specs` from the plan or else from the overlay. The standalone `install-torch.mjs` CLI must not crash on `install-index` (today it reads `plan.wheels.length`).
- AMD fallback to CPU: first `pip uninstall -y torch torchaudio` plus every name in `ROCM_PACKAGES` ([plan 314](314-amd-rocm-torch.md)), then the CPU recipe's preinstall, then the CPU overlay. Without the uninstall, `2.14.1+rocm7.14` satisfies `==2.14.1` and the ROCm packages stay behind under a `cpu` stamp.
- `resolveRequired` also hashes the file named by `PIP_CONSTRAINT`, when that is set. Unset, the hash is byte-for-byte what it was.
- Correct the comments these changes make false, in these files and in `amd-rocm.txt` and `cpu.txt`.
- **Tests:** detection in a container for the three cards and for "nvidia-smi fails, no kfd"; outside a container `lspci` as before; recipes per profile, platform and container; the AMD install's and the fallback's pip calls in order; the hash with, without and with a changed list. `server/src/tts/accelerator-profile.test.ts` and `install-torch-helpers.test.ts` pin the old Linux recipes and are updated here.
- **Mutations:** drop the container branch in detection; return null for Linux cpu; give native Linux amd the ROCm recipe; drop the uninstall from the fallback; leave the list out of the hash.

## Task 2 - One rule for "is the runtime complete"

- `runtimeState(repoRoot)` in `server/src/diagnostics/venv.ts` returns `'absent' | 'unfinished' | 'complete'` (L4). A `bin/python` that is a dangling link counts as "the folder exists": `existsSync` follows links, so check the folder and the stamp, not only the file.
- Used by all four places that decide this today: `models-status.ts` (`sidecarVenvPresent`), `venv-bootstrap.ts` (`detectVenvFn`), `setup-readiness.ts` (`venvCorePackageInstalled`) and `setup-diagnosis.ts` (`venv-missing` / `venv-broken`). Remove `sidecarVenvPresent` if nothing needs it afterwards.
- `VenvBootstrap`: an `unfinished` folder is removed before the bootstrap runs, with step text saying so. Removal goes through one helper that accepts only the resolved runtime folder and refuses a link or a junction.
- **Tests:** every input of the rule, in and out of a container, including an old native install without a stamp (complete) and a **real** dangling link; the job on an unfinished folder; the helper refusing a link and any other path.
- **Mutations:** count python alone as complete; skip the removal; let the helper follow a link.

## Task 3 - Parking the voice engine

`server/src/tts/sidecar-supervisor.ts` guards the GPU. Read its header and `sidecar-supervisor` tests before changing it. Add one state, do not reuse `held`:

- `park(reason)` and `unparkAndStart()`. While parked, `spawnOnce` returns without spawning and without counting a failure; `withSidecarHeld` and `resetAndRespawn` are refused with "The voice engine runtime is not installed yet." (or the update's text); `parked()` returns the reason or null. `recycling()` stays true, so the queue waits.
- `unparkAndStart()` clears the state and calls the same code as `resetAndRespawn()`, so a give-up count is cleared too. With auto-start off it clears the state and starts nothing.
- Boot (`server/src/index.ts`): park before the first start when `runtimeState` is not `complete` and auto-start is on, with one log line. With auto-start off nothing is spawned, so nothing is parked and the queue does not wait for an engine the user runs themselves. This comes before `bootStartSidecarAfterCoquiExtras`, which would otherwise run pip in a missing runtime.
- `VenvBootstrap` gets the supervisor through a seam. In `install` and `rebuild` mode **every** change to `installed` calls `unparkAndStart()` first when the engine is parked, directly and never through the HTTP route (that answers 409 in this state). "Every" includes the "Already installed." short-circuit and `recheck()`: a runtime completed from a terminal must not leave the engine parked behind a button that says installed.
- Diagnosis: parked reads as "runtime not installed", never as "crashed" or "gave up".
- **Tests** use the real supervisor with a fake spawn: parked at boot; install then start; the short-circuit and `recheck()` while parked; a hold and a restart refused while parked; auto-start off; no failure counted while parked. One test covers defect 1 end to end: empty runtime, boot, install, and a Kokoro install accepted straight afterwards.
- **Mutations:** spawn while parked; skip the start after the install; count a parked attempt as a failure.

## Task 4 - Rebuild

- `VenvBootstrap.start({ mode: 'install' | 'rebuild' })`, and the route accepts `{ rebuild: true }`. Rebuild stops the voice engine, removes the folder (task 2's helper), bootstraps, starts the voice engine.
- **Refuse first, before any hold,** while a generation, a voice design or an analysis runs, the way `server/src/routes/accelerator-profile.ts` does.
- Parked: no hold; `unparkAndStart()` at the end.
- **Every other state, auto-start off included:** `withSidecarHeld(fn, { fenceIfDown: true })`. Do not read the state first and choose a branch: that races, and with auto-start off it would miss an engine started outside Castwright. A refusal (outside engine, another job, still starting) ends the job with that sentence and removes nothing.
- After the hold: call `resetAndRespawn()` only if `exhaustedEvent()` is still true; a normal hold has already restarted the engine. **After a code-43 trip do not restart:** `resetAndRespawn()` would clear the trip, which `sidecar-health.ts` refuses to do on purpose. The trip stays, and the job says so.
- If the bootstrap fails the runtime is gone. Park **inside** `fn`, because releasing the hold spawns. With auto-start off the release spawns nothing, so the park is skipped.
- The bootstrap gets `ACCELERATOR` from the `tts.accelerator` setting, as today; with `auto` the child detects, because the stamp went with the folder.
- `venv-broken` carries the action `{ kind: 'venv-rebuild' }`. Today it offers a button that answers "Already installed.".
- **Tests**, on the real supervisor with a fake spawn: running; parked; gave up; tripped (the trip survives); auto-start off with and without an outside engine; held by another job; busy with a generation; a failed bootstrap ends parked with no spawn in between.
- **Mutations:** rebuild without stopping the engine; drop the busy check; park after the release instead of inside; call `resetAndRespawn()` after a trip.

## Task 5 - Knowing when a rebuild is needed

- `models-status.runtime` gains:
  - `profile`: from the stamp;
  - `wantedProfile`: `resolveProfile({ envOverride: <the tts.accelerator setting, null for auto>, wizardChoice: null, detected })`. **Not** `resolveInstallProfile`, which puts the stamp before detection, so nothing would ever differ. Detection runs once per process and is cached;
  - `needsRebuild`: `'python'` when the stamp's `pythonTag` differs or the runtime's python no longer resolves; `'card'` only in a container, when `profile` differs from `wantedProfile`; else `null`;
  - `fallback`: `{ wanted, reason }` from `.accelerator-fallback.json`. If it names the wanted card, `needsRebuild` is never `'card'`: that rebuild would fail the same way. `'python'` is reported whatever the marker says;
  - `job`: the running bootstrap job, so a page that did not start it can follow it;
  - `cardUnknown` (#6264): `true` only while the card check has not answered and nothing else names a card. `wantedProfile` is then a placeholder: the pages say the card could not be checked, name no size, and read again. Absent otherwise.
- Boot also parks the engine when `needsRebuild` is `'python'` and auto-start is on. The diagnosis then is `fail` with the action `venv-rebuild`.
- `ACCELERATOR` is set in no image or compose file. When a user sets it, the setting is locked, as today.
- **Tests:** a changed card with the setting on auto; a changed setting; a fallback marker; a native `nvidia` stamp on a machine without a card (no prompt); a changed Python; a runtime whose python is gone (parked at boot).
- **Mutations:** use `resolveInstallProfile`; ignore the fallback marker; drop the container check for `'card'`; do not park for `'python'`.

## Task 6 - Update the runtime after an image update

- In a container, at boot. Order: classify; park and run the update; Coqui extras; `unparkAndStart()`.
- **A job that takes over during the card check (#6264).** Boot parks, then waits for the card check (11 s at most). If a runtime job is then running, or the park is no longer the "updating" one, boot logs that the update waits for the next start and does nothing more: no update, no Coqui extras, no unpark, no start. That job's end starts the engine. An install or Rebuild that fails while the "updating" park is still in place releases it by boot's own rule: start when the core package is there, else park as not installed.
- **No runtime job while boot runs the Coqui extras (#6264).** They run pip in the runtime without being a job, so the bootstrap route answers 409 to install, rebuild and update alike ("The voice engine runtime is being updated. Try again in a few minutes."). The flag is set around that call only and cleared in a `finally`.
- Classify with `envOverride` set to exactly the value the job passes as `ACCELERATOR`: the `tts.accelerator` setting, or the stamped profile when `.accelerator-fallback.json` names the card in that setting (that runtime would otherwise never be updated again). One helper, `updateAcceleratorEnv`, answers both. Otherwise, after a card change not yet rebuilt, the server says `pip-in-place` and the child exits 1 on every start. Install and Rebuild pass the setting.
- `pip-in-place`: start the job with `mode: 'update'`, which skips the "Already installed." short-circuit. **In this mode the job never unparks.** `start()` returns before the work is done, so boot awaits the job's end, then runs the Coqui extras, then starts the engine. The server answers meanwhile. Readiness for the voice engine is `fail`, cause `venv-updating`, with the step.
- On failure: log it; if the core package is still there, start the engine and report `warn` with Retry; if not, stay parked and report `fail` with Rebuild. The stamp is unchanged, so the next start tries again, once per start.
- Retry: the route accepts `{ update: true }`. It is refused while busy, like Rebuild, and runs inside `withSidecarHeld(fn, { fenceIfDown: true })` with the same rules afterwards as Rebuild, because the engine is by then running on the old runtime. A plain install request would answer "Already installed.".
- `needs-reinstall`, or `needsRebuild` set: no automatic work.
- **Coqui's packages move with the runtime (#6265).** In `bootstrap-venv.mjs`'s `pip-in-place` branch, when `PIP_CONSTRAINT` names a file and the runtime's Python finds `coqui-tts`, the Coqui installer's pip steps run after the requirements install and before the stamp is written. No weights download and no audio check. A failed step, or an installed-check that gives no answer, exits 1 with the stamp unchanged, so the next start tries again.
- **Tests:** changed requirements and a changed version list each start the job and park the engine; unchanged ones do nothing; both kinds of failure; never outside a container; the order update, Coqui extras, start; a changed card setting starts no update; Retry with the engine running holds it, and is refused while busy.
- **Mutations:** drop the container check; let the update job unpark; treat failure as success; classify without the setting; Retry without the hold.

## Task 7 - ffmpeg installer (server)

- `server/src/ffmpeg/install-bootstrap.ts` and routes `GET /api/ffmpeg/detect`, `POST /api/ffmpeg/install`, `GET /api/ffmpeg/install/:id`, shaped like the Kokoro ones. Outside a container `POST` answers 409.
- Steps: download to `/data/ffmpeg.partial/`, check size and SHA-256 **before** unpacking, unpack with `tar`, write launchers `ffmpeg` and `ffprobe` (`LD_LIBRARY_PATH=<dir>/lib exec <dir>/bin/<name> "$@"`), run `-version` and check the three encoders, then rename into place. The folder comes from `HOME`. An unfinished download is removed on the next try.
- `diagnoseFfmpeg`: in a container a missing ffmpeg carries `{ kind: 'ffmpeg-install', label: 'Install ffmpeg' }`. `cachedHasLibFdkAac` (`server/src/tts/mp3.ts`) is the one cached ffmpeg answer: clear it after the install.
- If the download fails, the message gives a way out: put any Linux ffmpeg 6 or newer in `/data/bin`.
- **Tests:** success; wrong checksum never unpacks; network failure; retry after an unfinished one; a missing encoder; 409 outside a container; the diagnosis in both states; the cache cleared.
- **Mutations:** skip the checksum; drop the container check on `POST`; write plain links instead of launchers.

## Task 8 - Setup wizard: ffmpeg and analysis

- **Audio assembly:** in a container the missing card shows an Install button with progress and retry, and no package-manager commands. Outside a container it is unchanged.
- **Analysis:** in a container "Install Ollama" cannot work and is never offered. Show how to start the bundled one (`COMPOSE_PROFILES=ollama` in `.env`, then `docker compose up -d`) and how to use another address (`OLLAMA_URL` in `.env`, same command). Compose sets that variable, so the in-app field is locked. Say that this command recreates the container, so any install in progress must finish first.
- **Required checks:** the app stays locked until voice engine, ffmpeg, voice and analysis pass or warn. Keep this rule; add the test that ffmpeg missing in a container locks it.
- `blocker-fix-action.tsx`: add `ffmpeg-install`. CLAUDE.md's list of install routes without a mock: add `/api/ffmpeg/*`.
- **Tests:** component tests for each state, in and out of a container; an e2e spec for the ffmpeg step at phone and desktop size, with the routes stubbed.
- **Mutations:** offer `ollama-install` in a container; drop ffmpeg from the required checks.

## Task 9 - Setup wizard: voice step and Model Manager

- Before the download, name the card and the real size on disk: NVIDIA about 8 GB, AMD about 16 GB, CPU about 2 GB. "~2 GB" is in five places: `venv-bootstrap.tsx` (three), `api.ts` (the mock) and `setup-diagnosis.ts`.
- Step 1's "Detected" line comes from `wantedProfile`; today it knows only NVIDIA. The card picker stays there. Changing the card with a runtime installed leads to Rebuild.
- Show `venv-updating` by following `runtime.job`. Show Rebuild when `needsRebuild` is set, with a confirmation that names the download size and says that models and voices are kept. Show the fallback: "Your AMD card could not be used; running on the CPU."
- Model Manager always offers Rebuild, so a damaged runtime has a way out.
- On a CPU runtime, Qwen is shown as needing a graphics card, not offered.
- Without a graphics card Qwen is not recommended either: where its package is not installed and the runtime is the CPU one (or none yet and a CPU is wanted), Coqui leads the recommendation. This also applies outside a container.
- `blocker-fix-action.tsx`: add `venv-rebuild`.
- **Tests:** component tests for each state. **Mutations:** ignore `needsRebuild`; ignore `fallback`; skip the confirmation.

## Task 10 - Compose files and entrypoint

- `docker/entrypoint.sh`:
  - not started as root: one clear message and exit 1;
  - say so before a recursive `chown`;
  - create `/data/bin`, as the app user like every folder under `/data`; correct the owner of `/data`'s direct children, and of the listed nested folders when no part of their path is a link, with `chown -h`; a folder that cannot be changed, such as a read-only mount, warns and does not stop the start;
  - set `HOME=/data` for the commands run as the app user only;
  - replace `--clear-groups` with the owning groups of `/dev/kfd`, `/dev/dri/renderD*` and `/dev/nvidia*`, group 0 excluded; clear groups when there are none. Guard each path with `[ -e ]`: under `set -e` an unmatched pattern would stop the start.
- Compose: L10 and L11. `depends_on` keeps `ollama` with `required: false`. `extra_hosts: ['host.docker.internal:host-gateway']`. The LAN file keeps its `OLLAMA_URL`, but a value from `.env` wins.
- `verify.yml`: `docker compose config` for the AMD file.
- Static tests: `ollama` has the profile; no file sets `ACCELERATOR`; the AMD file passes both devices and publishes nothing beyond `127.0.0.1`; the existing rules cover the new file; each device path in the entrypoint is guarded.
- **Mutations:** remove the profile; restore `--clear-groups`; publish the AMD file on `0.0.0.0`; remove one guard.

## Task 11 - The image and its smoke test

One commit, because the smoke test and the image must change together.

- `Dockerfile`: L1 and L2. Remove the runtime layer and `docker/install-coqui-packages.mjs`. `git mv docs/testing/433-lean-constraints.txt docker/constraints.txt` and copy it to `/app/docker/constraints.txt`: without the copy every pip call fails.
- `docker/smoke.sh` stages:
  1. a bare run exposes nothing;
  2. first load on empty volumes: all required checks fail; start the runtime install and **kill the container about 30 s in**; a new container recovers and installs the runtime, ffmpeg and Kokoro through the API, then speaks, with no restart in between;
  3. a new container keeps everything and speaks;
  4. an older hash in the stamp triggers the update, then speech;
  5. a file owned by group 4242 mounted at `/dev/dri/renderD128`: the app's `id -G` has 4242;
  6. programs, a `.curlrc` and links planted in `/data` by the app user (a parent link included) do nothing as root after a restart; volumes mounted in `/data`, nested ones too, get the app's owner; a read-only one warns; the health check ignores `http_proxy`;
  7. LAN mode as now.
  - `ACCELERATOR` is passed only when set. Unset, detection decides, and the stamp must say `cpu` on a runner without a card.
- `verify.yml`: a manual dispatch runs the smoke test with `ACCELERATOR=nvidia`, a pull request without it. Fail above 600 MB (L12) and print the size.
- `ci-scope.mjs`, docker scope: add the bootstrap and ffmpeg installers, `sidecar-supervisor.ts`, `diagnostics/venv.ts`, `routes/setup-readiness.ts`, `routes/setup-diagnosis.ts`, `routes/models-status.ts`, `server/src/index.ts` and `server/src/app.ts`.
- Static tests in `docker-files.test.mjs`: no `ffmpeg` in the apt line; no `bootstrap-venv` in the Dockerfile; the four `ENV` values; the copied list is at the `PIP_CONSTRAINT` path; the list names none of the packages L3 leaves out.
- **Mutations:** put ffmpeg back in the apt line; drop `SIDECAR_VENV_DIR`; drop the copy of the list; remove the size check; remove the kill.

## Task 12 - Release

- `release.yml`, `docker-image` job: smoke with `ACCELERATOR=nvidia`; the size check; **after the push**, upload the four compose files to the release. Push `latest` only when the tag is the highest released version, so a patch of an older line cannot move it back. Drop the "about 16 GB" comment.
- Before merge, run `gh workflow run verify.yml --ref feat/ops-433-docker-image` once: it installs the NVIDIA runtime on a real runner. Set both jobs' time limits from that run, and record its time and free disk.
- **Tests and mutations** as in plan 306 task 6, plus: upload the compose files before the push; always push `latest`.

## Task 13 - Docs

- `INSTALL.md`, the wiki and both release-notes files: the small image; what the wizard downloads, with sizes; disk needed per card (about twice the runtime's size while installing); set `PUID` and `PGID` **before** the first start; download the compose files from the release, and that the image appears some time after the release itself; the AMD file, marked experimental; **use your own Ollama or another server**, on the same machine (it must listen on more than `127.0.0.1`) or elsewhere; update; **back up** (`/data` holds saved keys and paired devices, books are in the library folder); **remove**; `down -v` also deletes the runtime.
- Plan 306: mark D4 and the sidecar constraint replaced, and mark its measured sizes as history.

## Task 14 - Acceptance register

- Reword the native Linux row for this layout. Add a row for an AMD card on Linux: detection, ROCm install, Qwen speaks on the GPU, Ollama uses the card. Follow plan 306 task 9 for the mechanics.

## Verify

Everything in the briefs, and on this machine with the GPU:

- first load from empty volumes in the browser, by the wizard alone and with no restart;
- Kokoro, Qwen and Coqui speak; a chapter renders and exports with the new ffmpeg;
- a cut-off install; a card change from cpu to nvidia with Rebuild; a new container; an update by changed list;
- an Ollama on the host; the profile set in `.env` and on the command line, and `docker compose down` in both cases;
- the AMD install with `ACCELERATOR=amd`: it must end with the stamp `amd` and torch `2.14.1+rocm7.14`. A `cpu` stamp is a failure, not a pass;
- `docker logs` hold no token or pairing code;
- a native Windows install still starts, and its Model Manager shows no new prompt.

Then the review gate, and a **final review by Fable** at the owner's request, before the PR leaves draft.
