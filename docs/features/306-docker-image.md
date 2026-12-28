---
status: active
issue: 433
depends-on: 49
---

# 306 - Docker image and compose file (ops-2, #433)

**Goal:** `docker compose up -d` on a Linux box with an NVIDIA GPU gives a working Castwright at `http://localhost:8080`, models and settings survive a container being replaced, and every release tag publishes the image to GHCR.

**Reference:** the files that were built and run for this plan are [`Dockerfile`](../../Dockerfile), [`.dockerignore`](../../.dockerignore), [`docker-compose.yml`](../../docker-compose.yml), [`docker-compose.cpu.yml`](../../docker-compose.cpu.yml), [`docker-compose.lan.yml`](../../docker-compose.lan.yml), [`docker/entrypoint.sh`](../../docker/entrypoint.sh) and [`docker/smoke.sh`](../../docker/smoke.sh). [Plan 307](307-docker-lean-image.md) changed them since: it removed `docker/install-coqui-packages.mjs` and added `docker/constraints.txt`. If this plan and one of them disagree, stop and report it.

## Decisions

The ticket was written in May 2026. These are the points where the code has moved on or a choice was needed.

| # | Decision | Why |
|---|---|---|
| D1 | **Two services, not three:** `castwright` (web app, server and sidecar in one container) and `ollama`. Only 8080 is published. | The server serves the built frontend, so there is no 5173 service. It starts, restarts and configures the sidecar as a child process on `127.0.0.1`, installs engines into its venv, and shares its voice files. A separate sidecar container would lose all of that. |
| D2 | **One image, NVIDIA profile, `linux/amd64`.** It also runs without a GPU: Kokoro on the CPU. | A second CPU image would double the build and test cost. The smoke test runs the published image itself on a runner with no GPU. |
| D3 | **Two volumes:** `/data` (named) and `/workspace` (bind mount from the host). | Books stay ordinary files the user can back up. `HOME=/data` puts user settings, the Hugging Face cache, XTTS weights and the mkcert CA on the volume with no per-path settings. Four paths under the app root have no override, so they are links into `/data`. |
| D4 | **Replaced by [plan 307](307-docker-lean-image.md): the venv is not in the image; it is installed on first load into `/data/venv`.** Original decision: **The venv is in the image, never on a volume** (the 2026-06-12 decision Z on the ticket). **Coqui's Python package is baked in; its weights are not.** | The Model Manager installs that package into the venv, so it would vanish with the container and leave 1.8 GB of weights that cannot load. |
| D5 | **Local mode has no login, so compose publishes it to `127.0.0.1` only.** The image does not set `BIND_HOST` or `LAN_HTTPS`. | A client that reaches the server through Docker's bridge is never loopback, so the usual "this computer is trusted" rule cannot apply. Publishing to loopback gives the same trust, on Docker Engine 28 or newer: older engines let machines on the same network segment reach ports published to `127.0.0.1`, so 28 is the documented minimum. A bare `docker run -p 8080:8080` answers nothing instead of exposing an open API. |
| D6 | **LAN mode uses the host's network** (`docker-compose.lan.yml`, Linux only). **No `LAN_HOST` setting is added.** | The ticket asked for `LAN_HOST` so that the pairing code carries the host's address. With host networking the server sees the real addresses, so the pairing code, the certificate and the origin check are all right with no code change, and loopback on the host is trusted, so pairing can be started there or through an SSH tunnel. |
| D7 | **The in-app updater is off in a container.** | It would unpack a release into the container's own layer and then stop the container. Updating is `docker compose pull && docker compose up -d`. |
| D8 | **The image build is a leg of `verify.yml`**, not its own workflow. | `npm run verify` is the only battery check that `main` requires. A separate workflow could be red and still merge. |
| D9 | **The image is built from the release zip**: build the zip, unpack it, drop its two source folders. | One list of runtime files (`scripts/build-release-zip.mjs`), already guarded by `release-manifest.test.mjs`. |
| D10 | **Plain `docker build` and `docker push`** in the workflows. | The ticket named `docker/build-push-action`; a third-party action with write access to packages is not needed for three plain commands. |
| D11 | **In a container the library folder is always `/workspace`.** The folder saved in the app is ignored and its field is hidden. | That setting outranks `WORKSPACE_DIR`. A host path typed into the setup wizard would stop the server from starting, or put books in the container's own layer, where `docker compose down` deletes them. |
| D12 | **In a container with LAN mode off, both pairing-session routes answer 403 with the `docker-compose.lan.yml` instruction, before the origin check.** The Listen dialog shows it, and Admin hides both authorize buttons. | Docker's bridge makes every browser look remote, so the origin refusal would send the user to the computer they are already on. The text is shared with the certificate card (`server/src/container-lan-hint.ts`). |

**Community request #4588.** Its author offered a Dockerfile and was invited on 2026-12-15 to open a PR. There is no PR or public fork as of 2026-12-23. Their finding that `npm run start:prod` exits and stops the container is used here and credited in the release notes. If their PR appears before task 4 starts, stop and post `AGENT BLOCKED`: the owner decides how to combine them.

## Measured (2026-12-23, Docker Desktop 4.103 on Windows 11, RTX 4070 Laptop 8 GB)

**History:** these sizes and results are for the image with the runtime inside it, which was never released. [Plan 307](307-docker-lean-image.md) replaced it and has the current measurements.

These are results from the reference files, with `coqui-tts` pinned as in #6136.

| Check | Result |
|---|---|
| Build | 11 to 13 min. 15.8 GB on disk, 5.2 GB to download. The Python environment is about 9 GB of it. |
| `smoke.sh`, with `--gpus all` and without | Pass, about 65 s each. |
| `smoke.sh` on three broken images: API open by default; voices folder not on the volume; no account for the `PUID` | Fails on all three. |
| Compose stack with Ollama in its own container, `PUID=1234` | Setup checks all pass. Published on `127.0.0.1:8080` only. Files in `/data` and `/workspace` belong to 1234. |
| Kokoro, Coqui and Qwen installed through the app | All three installed and produced audio on the GPU. |
| `docker compose down`, then `up` | Kokoro, Coqui and the Ollama model still there, and Kokoro and Coqui speak. |
| Library folder read-only, or owned by someone else | Starts, and logs one warning that names the `PUID`. |
| `docker stop` | 0.8 s, exit code 0. |
| LAN mode with host networking | HTTPS on 8443; the certificate for phones can be downloaded; the host itself is trusted; a LAN address without a token gets 401; pairing starts and its code carries the host's address. |

Building with the companion APK argument also works. Not checked: a native Linux host, a phone, a full chapter render, and disk space on a GitHub runner. In LAN mode the port 443 shortcut and the `castwright.local` name do not work in the container; both only log a line, and the `:8443` address works.

## Global constraints

- *Replaced by [plan 307](307-docker-lean-image.md), which changes the sidecar installers.* Nothing under `server/tts-sidecar/**` changes. The image reuses its installers as they are.
- No behaviour changes outside a container, except task 3 (a reachable Ollama counts as installed).
- `CASTWRIGHT_CONTAINER` is read directly from the environment, like `APP_RUN_DIR` and `BIND_HOST`. It describes how the app was packaged, so it is not a Settings knob.
- Shell files stay LF (`.gitattributes` already pins `*.sh` and `*.mjs`): a CRLF entrypoint fails at container start with `no such file or directory`.
- **#6136 (pin `coqui-tts`) must be on `main` first.** Without it the image bakes in 0.28.0 or later, and Coqui's weights are never found after they download. Tasks 1 and 4 check it: `grep -c "coqui-tts==" server/tts-sidecar/scripts/install-coqui.mjs` must print at least 1, otherwise `AGENT BLOCKED`.

## Task 1 - Server: know it is in a container, refuse the in-app updater

- New `server/src/container.ts`: `export function isContainer(env: NodeJS.ProcessEnv = process.env): boolean` returning `env.CASTWRIGHT_CONTAINER === '1'`.
- `server/src/routes/upgrade.ts`: `/stage` and `/apply` answer 409 `{ error, code: 'container' }` before anything else, `/stage` before the upload is read. Sentence: `Castwright is running in a container. Update it with "docker compose pull", then "docker compose up -d".`
- `server/src/routes/info.ts`: add `container: isContainer()`. `openapi.yaml` lists only the pinned field of `/api/info` and allows others, so it does not change.
- `server/.env.example`: nothing. The image sets the variable, users do not.
- **Tests:** both routes answer 409 with the code when the variable is `1`, and nothing is written to the staging folder; both behave as before when it is unset or `0`; `/api/info` carries `container` in both states.
- **Mutations:** drop the check from `/stage`; drop it from `/apply`; return `false` from `isContainer`.

## Task 2 - The library folder is fixed in a container

- `server/src/workspace/paths.ts`: `readBootOverride` returns `null` first thing when `isContainer(env)`. `WORKSPACE_SOURCE` gains the value `'container'`, used whenever `isContainer()` is true. Update the precedence comment.
- Add `'container'` to `workspaceSource` in `openapi.yaml` (near line 7178) and to the type in `server/src/routes/user-settings.ts:69`, then run `npm run openapi:types`.
- `src/components/setup/step-library.tsx` and the Workspace section of `src/views/account.tsx`: when `account.workspaceSource === 'container'`, do not render the input, its restart note, its help text or (in the wizard) its label and Save button. Show instead: `This folder is set by the container. To use another one, change CASTWRIGHT_WORKSPACE and run docker compose up -d.` The read-only path stays.
- **Tests:** `paths-boot-override.test.ts`: a saved override is ignored with the variable at `1`, honoured without it. `paths-precedence.test.ts`: source `container` and the root from `WORKSPACE_DIR`, with an override saved. `step-library.test.tsx` and `account.test.tsx`: no input and the sentence for `container`, today's controls for `env`.
- **Mutations:** drop the `isContainer` line from `readBootOverride`; ignore `container` in `step-library.tsx`; ignore it in `account.tsx`.

## Task 3 - Server: a reachable Ollama counts as installed

`GET /api/ollama/detect` only runs `ollama -v`, so with Ollama in its own container, or on another machine, the wizard offers to install something that is already running.

- In `server/src/ollama/install-bootstrap.ts`, `detect()` keeps the local check first. If that finds nothing, it asks `getResolvedOllamaUrl()` (`server/src/config/ollama-resolved.ts`) for `/api/version`, with a 2-second limit. A 200 with a string `version` gives `{ installed: true, version }`. Anything else gives today's result. (Since #6138, on Linux the local check is skipped and only the server counts.)
- The probe is an option of the constructor, like `detectOllama`. Its default is wrapped in `refuseUnderVitest` like the neighbouring defaults, and that refusal must escape rather than read as "not installed" (see the comment near line 130). Existing `detect()` tests that inject only `spawnFn` or `detectOllama` (`install-bootstrap.test.ts`, near lines 97 to 116; `ollama-health.test.ts`, near line 715) must inject a probe too.
- **Tests:** no local binary and a reachable server gives installed with that version; no local binary gives not installed for an unreachable server, for a 500 whose body has a valid `version`, and for a 200 without `version`; with a local binary the probe is never called.
- **Mutations:** skip the probe; accept a non-200.

## Task 4 - The image

- Move the reference files with `git mv`: `Dockerfile`, `docker-compose.yml`, `docker-compose.cpu.yml` and `docker-compose.lan.yml` to the repo root, `dockerignore` to `.dockerignore`, and `entrypoint.sh`, `smoke.sh` and `install-coqui-packages.mjs` to `docker/`. Delete the reference README and folder. Do not change the files' contents.
- Scripts are run as `bash docker/smoke.sh ...`, and the Dockerfile sets the entrypoint's mode, so no executable bit is needed in git.
- New `scripts/tests/docker-files.test.mjs`, static and fast, no Docker needed. Read every file as text, line by line. Do not parse the YAML (`!reset` breaks plain parsers) and add no dependency.
  1. Every published port in all three compose files starts with `127.0.0.1:`.
  2. The Dockerfile's `ENV` instructions set neither `BIND_HOST` nor `LAN_HTTPS`. Drop comment lines and join continued lines first, and look at `ENV` only: a comment and the health check mention these names.
  3. `.dockerignore` lists `**/.env`, `server/tts-sidecar/voices`, `server/tts-sidecar/.venv`, `server/workspace`, `server/audio`, `server/handoff` and `.run`. These can hold keys and cloned voices.
  4. Every folder the Dockerfile links into `/data` is created by the entrypoint.
  5. The entrypoint creates an account for a `PUID` that has none (Coqui's import looks the user up and fails without one).
  6. The Dockerfile's `python3.12` matches `server/tts-sidecar/python-tag.txt` (`cp312`), and its Node major satisfies `engines.node`.
  7. `docker/*.sh` contain no CR.
  8. Only the `castwright` service sets `network_mode`, and its block then also sets `LAN_HTTPS: '1'` and `BIND_HOST: !reset null`. Host networking without them opens the API, with no login, to the whole network, and Ollama has no login in any mode.
- `.gitattributes`: pin `Dockerfile`, `.dockerignore` and `docker-compose*.yml` to `text eol=lf`. The Windows leg runs this test too and would otherwise check them out with CRLF.
- `scripts/verify-cache.mjs`: add `Dockerfile`, `.dockerignore`, `docker-compose*.yml`, `docker/**` and `server/tts-sidecar/python-tag.txt` to the inputs of `test:hooks`, which runs this test. Without that, a pull request that opens the port to the network would not run the test that forbids it. Add a `ci-scope.test.mjs` case: a change to `docker-compose.yml` alone sets `step_test_hooks`.
- **Mutations:** `0.0.0.0:8080:8080` in compose; `ENV LAN_HTTPS=0` in the Dockerfile; remove the `voices` line from `.dockerignore`; remove `sidecar-run` from the entrypoint; remove the `useradd` line from the entrypoint; add `network_mode: host` to the `castwright` service in `docker-compose.yml`; remove `docker-compose*.yml` from the `test:hooks` inputs.

## Task 5 - CI: build and smoke-test the image on pull requests

- `scripts/ci-scope.mjs`: a `docker` key in `CI_ONLY`. It is true for `Dockerfile`, `.dockerignore`, `docker-compose*.yml`, `docker/**`, `scripts/build-release-zip.mjs`, `scripts/setup-lan-certs.mjs`, `scripts/lib/**`, `server/tts-sidecar/requirements/**`, `server/tts-sidecar/scripts/**`, `server/tts-sidecar/python-tag.txt`, `server/tts-sidecar/start.sh`, `server/package.json`, `server/package-lock.json`, `.github/workflows/verify.yml`, `scripts/sync-docs-to-public.mjs`, `scripts/clear-stale-vite-lock.mjs`, `docs/local-llm.md`, `LICENSE`, `NOTICE`, `vite.config.ts`, and the four files that decide who may call the API: `server/src/bind-host.ts`, `server/src/loopback.ts`, `server/src/lan-auth.ts` and `server/src/routes/export-lan.ts`. `shared` already covers the root manifests.
- `.github/workflows/verify.yml`: a `docker` job, `needs: detect`, `ubuntu-latest`, `timeout-minutes: 45`, in the aggregator's `needs:`. Steps: checkout; free disk space (`sudo rm -rf /usr/share/dotnet /usr/local/lib/android /opt/ghc`, then `df -h /`); `docker build -t castwright:ci .`; `docker compose ... config -q` for the base file, base with the CPU file, and base with the LAN file; `bash docker/smoke.sh castwright:ci`; `df -h /` again, also after a failure.
- `workflow-wiring.test.mjs` has fixed rules for a new leg; read its header first. Conditions sit on the steps, never on the job. Every conditional step has its marker comment directly above `- name:` and its `if:` directly below: `# leg: docker` on the smoke step, `# supports: docker` on the others. All use the same condition, `docker` or `shared`; the final `df -h /` step wraps it as `!cancelled() && (...)`, as an existing step near line 242 does. The `REQUIRED_LEGS` entry is `docker` with `'docker|shared'`. Do not loosen a rule to make a step pass.
- **Tests:** `ci-scope.test.mjs` cases for a hit on each pattern and a miss on `src/App.tsx`; `workflow-wiring.test.mjs`: the `REQUIRED_LEGS` entry, and an assertion that the smoke step has no `|| true` and no `continue-on-error`.
- **Mutations:** drop `docker` from the aggregator's `needs:`; append `|| true` to the smoke step; drop `docker/**` from the scope key.

## Task 6 - Release: publish to GHCR

- `.github/workflows/release.yml`: a `docker-image` job, `needs: publish`, so an image failure can never hold back a release, `timeout-minutes: 60`, job-level `permissions: { contents: read, packages: write }`. Steps: checkout; free disk space; download the `companion-apk` artifact to `companion-apk/`; `docker build` with `--build-arg COMPANION_APK_SRC=companion-apk/castwright-<tag>.apk` and the labels `org.opencontainers.image.source`, `.version`, `.revision` and `.licenses`; `bash docker/smoke.sh` on that image; `docker login ghcr.io` with `GITHUB_TOKEN` on stdin; push `:<tag>`; push `:latest` only when the tag has no `-` suffix.
- The image name is the literal `ghcr.io/dudarenok-maker/castwright`, as in `docker-compose.yml`. Do not build it from `github.repository`, which has a capital letter that image names cannot have.
- Raise `retention-days` of the `companion-apk` artifact from 1 to 7, so that a failed image job can be re-run after a day.
- **Tests** in `workflow-wiring.test.mjs` or a sibling: the push steps come after the smoke step; the job needs `publish`; `latest` is conditional; `publish` does not need this job; only this job has `packages: write`; the pushed name equals the one in `docker-compose.yml`.
- **Mutations:** move the push above the smoke step; make `latest` unconditional; capitalise the image name.
- **Owner, once, after the first release that runs this:** GHCR packages usually start private. Open the package's settings on GitHub and make it public, then check `docker pull` works signed out.

## Task 7 - Frontend: the updates card in a container

- `src/lib/types.ts` `AppInfo`: `container?: boolean`. The mock answers `false`.
- `src/components/upgrade-card.tsx`: when `info.container` is true, hide the file picker and its button, and replace the intro sentence with: `Castwright is running in a container. To update, run docker compose pull, then docker compose up -d. Your library, settings and voices are kept.` The version line, the update notice and "See what's new" stay.
- While `info` has not loaded, render the button as today.
- **Tests** (component only; the e2e mock runs inside the page and cannot be overridden from a spec): with `container: true` there is no button and no file input, and the sentence and the update notice are there; with `false` and with the field absent, the card is as today.
- **Mutation:** ignore `info.container`.

## Task 8 - User docs and release notes

- `INSTALL.md`: a "Docker (Linux)" section after "Install — Linux", and a row wherever the install options are listed. Cover:
  - what is needed: Docker Engine 28 or newer (older ones let the local network reach a port meant for this machine only), Docker Compose 2.24.4 or newer (the override files use `!reset`), the NVIDIA Container Toolkit, about 16 GB for the image plus models. Print the command that shows the engine version: `docker version --format '{{.Server.Version}}'`;
  - that this was tested with Docker Desktop, and a native Linux host with a GPU is not confirmed yet (register row, task 9). Ask people to report how it goes;
  - fetch `docker-compose.yml`, `docker compose up -d`, open `http://localhost:8080`; from another computer, `ssh -L 8080:localhost:8080 <server>`;
  - installing models in the setup wizard, Ollama models included; removing an Ollama model with `docker compose exec ollama ollama rm <model>`, because the app's Remove button needs Ollama on the same machine;
  - where data lives: models and settings in a Docker volume, books in `CASTWRIGHT_WORKSPACE`. That variable is the only way to choose the library folder, and an existing folder must be writable by `PUID` and `PGID`. An export sync folder set in the app must be under `/workspace` too, or its files are lost at the next update;
  - security: local mode has no login. In both modes, a reverse proxy or tunnel on the same host counts as "this computer" and is let in without a token, so the proxy needs its own login;
  - updating, and `docker image prune` afterwards, because each old image keeps about 16 GB; running without a GPU; `docker compose down -v` deletes models and settings, never books;
  - phones and tablets with the LAN file: pairing is started from the server itself or over `ssh -L 8443:localhost:8443 <server>`, and ports 8443, 9000 and 11434 must be free, so an Ollama already running on the host has to be stopped; the host's firewall must allow 8443. On the phone, download the certificate from `https://<server>:8443/cert/root.crt` and install it: the `npm run install:cert-mobile` command that the app mentions does not exist in a container.
- `docs/wiki/Installing-Castwright.md`: the same section. `README.md`: one line where install options are linked.
- `docs/release-notes-next.md` and `RELEASE_NOTES.md` under 1.19.0. Credit @famewolf for #4588.

## Task 9 - Acceptance register

- One new row in group E of `docs/testing/onbox-acceptance-register.md`, following that file's own rules: take the ID from the group's `next-id` and raise it, mirror the row in the live view HTML, then `npm run register:build`, the publish-token stamp, and `npm run check:onbox-register`.
- Prerequisite: a native Linux host with an NVIDIA GPU and the NVIDIA Container Toolkit. Run it with a `PUID` other than 0. Observe: `docker compose up -d` from the published image; the output of `ls -l /dev/nvidia*`; Qwen reports the GPU; a chapter of the sample book renders; the workspace files belong to `PUID`; `down` then `up` keeps the models; with the LAN file, a phone pairs and plays. This plan's checks ran on Docker Desktop, which reaches the GPU another way. If `/dev/nvidia*` belongs to a group and is closed to others, the app's user cannot open it, because the entrypoint drops extra groups: then the entrypoint has to change.
- `docs/features/INDEX.md`: this plan's line to its shipped wording.
- Do not publish the live view. The supervise child does that after the merge.

## Acceptance

1. `docker compose up -d` with a GPU and a fresh bind-mounted library folder brings up both services, the app on 8080. *(verify child, on the dev box)*
2. The setup wizard's checks pass with Ollama in its own container.
3. A model installed through the app is still there, and still speaks, after `docker compose down && docker compose up -d`. This includes Qwen, the default engine. *(verify child)*
4. A tag publishes the image. *(first release after merge)*
5. A library folder typed into the app's settings changes nothing in a container.
6. A bare `docker run -p` exposes nothing; LAN mode answers 401 to a LAN address without a token.

## Out of scope

- AMD GPUs, `arm64`, Kubernetes, Podman, rootless Docker, SELinux labels, Windows or macOS as documented Docker hosts.
- A login for local mode. Someone who wants it on the network uses the LAN file or their own proxy with a login.
- The in-app Ollama installer on Linux. Reading the code for this plan showed that it downloaded a `.tgz` and ran it with `bash`, which could not work, and its download address also answered 404. Solved since, in #6138: the app no longer installs Ollama on Linux, and the card shows the official install command with **Check again**. Compose users never need it after task 3.
- Removing an Ollama model from the app when Ollama is in another container: the app runs a local `ollama rm`. INSTALL gives the command instead.

## Ship notes

(Filled in when shipped.)
