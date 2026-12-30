# Installing Castwright

This page duplicates [INSTALL.md](https://github.com/dudarenok-maker/Castwright/blob/main/INSTALL.md)
with screenshots. INSTALL.md remains the authoritative offline reference
shipped inside the release zip — if the two ever disagree, INSTALL.md wins.
Already installed? Jump straight to [Getting Started](Getting-Started) for the
condensed quickstart.

This guide walks a deployer through bringing the app up on a clean Windows, macOS, or Linux machine after extracting `castwright-vX.Y.Z.zip` from a [GitHub release](https://github.com/dudarenok-maker/Castwright/releases).

Running a Linux server with Docker? Skip the zip and see [Docker (Linux)](#docker-linux).

After install you'll have a single command (`npm run start:prod`) that brings up the Node server, the Python voice engine (port 9000), and the built frontend.

> **New in v1.13.0 — LAN HTTPS is on by default.** A production start now serves over **HTTPS on `:8443`, bound to every interface**, so phones, tablets, and the Android companion work out of the box — no more discovering `npm run start:lan` by hand. On first launch the app provisions a local `mkcert` certificate automatically (Pinokio installs `mkcert` for you; native installs use the copy you install once, below). If no certificate can be made, it **falls back cleanly to `http://localhost:8080` on the local machine only** — it never fails to start. A `LAN_AUTH_TOKEN` is auto-generated so the LAN API is authenticated (devices still pair) from the first boot. To opt back out, set `LAN_HTTPS=0` in `server/.env`. Full details in [Mobile + tablet access over LAN HTTPS](#mobile--tablet-access-over-lan-https) below.

---

## Prerequisites

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/installing-castwright/01-prerequisites-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/installing-castwright/01-prerequisites.png">
  <img alt="The Setup Wizard's Environment step, checking OS, GPU, and accelerator profile" src="images/installing-castwright/01-prerequisites.png">
</picture>

- **Node.js 24.16 or newer** (older Node releases have a networking crash on Windows, so Node 22 is no longer supported; Vite 8 needs ≥20.19 / ≥22.12, and the repo targets Node 24) — <https://nodejs.org>
- **Python 3.12** (exactly — the sidecar bootstrap probes for 3.12 and refuses other versions)
  - Windows: `winget install --id Python.Python.3.12` (or the <https://python.org> installer — tick "Add to PATH")
  - macOS: `brew install python@3.12`
  - Linux (Ubuntu / Debian): `sudo apt install python3.12 python3.12-venv`
  - Linux (Fedora / RHEL): `sudo dnf install python3.12`
- **ffmpeg 6.0 or newer on PATH** (server encodes chapter audio to MP3, and reads ffmpeg's loudness measurements back — that output is version-sensitive, so we state a floor). Ubuntu 24.04+, Debian 13+, current Homebrew, winget and conda-forge all satisfy it. Ubuntu 22.04 does not, and has no supported route to 6.0 in its own repositories — its archive build is 4.4 and the `ffmpeg` snap is 4.3.1 (2020), i.e. older still. Upgrade to 24.04+, or install a newer ffmpeg yourself and put it first on `PATH`.
  - Windows: `winget install Gyan.FFmpeg`
  - macOS: `brew install ffmpeg`
  - Linux: `sudo apt install ffmpeg` (or `sudo dnf install ffmpeg`)
- **~6 GB free disk** (Kokoro TTS weights ~1.1 GB + PyTorch ~2.5 GB + Node modules + the Python venv). An AMD card needs much more: see "Disk space on Windows" under AMD GPU, or the table in the Docker section.
- **A GPU is optional but strongly recommended** (Kokoro on CPU is ~10× slower than on a modest GPU):
  - Windows / Linux: an **NVIDIA GPU with driver 580 or newer** (CUDA 13), GTX 16 series, RTX 20 series or newer. The sidecar bootstrap pre-installs the CUDA 13.2 (`cu132`) PyTorch build automatically, so GPU works out of the box. Older cards are not supported: Kokoro runs on the CPU on them. Whisper on the graphics card is optional and needs one more library (about 600 MB), which the app downloads when you choose the card (not on Linux on ARM, where Whisper runs on the CPU). Updating an NVIDIA install to 1.19.0 downloads about 3.5 GB; keep at least 15 GB free.
  - macOS: a Mac needs **Apple Silicon (M1 or newer)** and **macOS 14 or newer**. The GPU is used automatically via Metal (`mps`) — no drivers, no CUDA, no config. The voice engine cannot be installed on an Intel Mac.
  - **AMD GPU — experimental preview.** Auto-detected (or force with `ACCELERATOR=amd`); see "AMD GPU (experimental)" below. Qwen/Coqui run on **ROCm**, Kokoro on **CPU**, and a failed ROCm install **falls back to a working CPU install** automatically — so it never blocks setup. Without an NVIDIA card, any AMD graphics, also a chip built into a Ryzen processor, gets this setup; `ACCELERATOR=cpu` avoids it.

> **PyTorch / CUDA.** `torch==2.14.1+cu132` + `torchaudio==2.11.1+cu132` (a matched pair; macOS takes the same versions without `+cu132`) are explicit sidecar requirements (recent `coqui-tts` no longer pulls torch transitively) — used by the Coqui XTTS and Qwen engines (Kokoro uses ONNX Runtime, no torch). We **drop coqui-tts's `[codec]` extra** from the core install: the sidecar does its audio I/O with the stdlib `wave` module and NumPy — Kokoro is ONNX, Qwen and the XTTS clone path read and write PCM directly — and never calls torchaudio's loader, so torchaudio's 2.9 backend removal doesn't affect it. The opt-in Coqui add-on separately installs `torchcodec` (`--no-deps`, so it can't perturb the pinned torch) purely to satisfy `coqui-tts`'s import-time presence check — recent `coqui-tts` raises at *import* time unless `torchcodec` is merely **present** — and it is never invoked. On an NVIDIA box the bootstrap pre-installs that pair and six NVIDIA CUDA 13 libraries from `https://download.pytorch.org/whl/cu132`, in one pip call, before the overlay. The setup script in the install steps below does this for you: it finds your graphics card, picks the matching package list and, on NVIDIA, adds that index. Don't install the packages by hand: a runtime made that way runs Kokoro on the CPU ([why, and the fix](Troubleshooting#kokoro-runs-on-the-cpu-although-you-have-an-nvidia-card)).

> **AMD GPU (experimental preview).** The installer detects an AMD GPU and selects the **`amd`** accelerator profile (or force it with `ACCELERATOR=amd` in `server/.env`, the first-run wizard, or the `#/advanced` **Accelerator profile** knob). The setup script in the install steps below doesn't read `server/.env`: for it, set `ACCELERATOR` in the terminal. On that profile **Qwen and Coqui run on ROCm** and **Kokoro runs on CPU** — DirectML was validated and **cannot run the Kokoro model** (its ConvTranspose op fails in `onnxruntime-directml`), so Kokoro stays on the CPU EP. It was tried on Windows on a built-in Radeon 780M, not on a separate AMD card: the app installed, designed Qwen voices and rendered a short chapter there, taking about 1.4 times as long as the audio lasts ([results](https://github.com/dudarenok-maker/Castwright/blob/main/docs/testing/onbox-2026-12-30/6340-radeon-780m.md)). Coqui spoke three test lines there, run directly and not through the app, taking about 8 times as long as the audio lasts. The accelerator profile is stamped into the venv, so switching it later rebuilds the environment; your books and designed voices are untouched (they live in the workspace dir, not the venv). More detail: [`server/tts-sidecar/README.md`](https://github.com/dudarenok-maker/Castwright/blob/main/server/tts-sidecar/README.md#accelerator-profiles-nvidia--amd--cpu--apple).
>
> **What gets installed**, before the requirements:
>
> - **Windows:** `torch` 2.11.0+rocm7.14.1 and `torchaudio` 2.11.0+rocm7.14.1 from `https://repo.amd.com/rocm/whl-multi-arch`.
> - **Docker (Linux):** `torch` 2.14.1+rocm7.14 and `torchaudio` 2.11.1+rocm7.14 from `https://download.pytorch.org/whl/rocm7.14`.
> - **Linux outside a container:** no ROCm build is installed.
>
> **Cards and drivers.** AMD supports Radeon RX 7000 and 9000, some Radeon PRO cards and recent Ryzen AI chips; see [AMD's compatibility matrix](https://rocm.docs.amd.com/en/docs-7.14.1/compatibility/compatibility-matrix.html). RX 6000 cards are not on AMD's list, but their files are included, so they may work. RX Vega 56/64, Radeon VII and the graphics in older Ryzen chips run on the CPU. On Windows, AMD asks for **Windows 11 25H2 with Adrenalin 26.6.4**; it lists no other Windows version, so older ones may not work. An older driver may still work, as it did here. On Linux, AMD asks for `amdgpu` 30.10.0 to 31.40.1. With two Radeon devices (a card and a processor with built-in graphics, say) the app takes the first one, so you may have to choose the device yourself, for example `QWEN_DEVICE=cuda:1` in `server/.env`.
>
> **Windows path limit.** AMD's files have very long names. The voice engine runtime's folder may have at most 76 characters, which means the Castwright folder may have at most **51** characters for a git install or a plain folder, and **71** for a versioned install. With a longer path, a new install runs on the CPU, and an update of a working AMD runtime is refused without changing it (an update from inside v1.16 or older keeps the old PyTorch instead). Move Castwright to a shorter folder, or turn on Windows long paths, which should lift the limit (we have not tested an install with them on): in PowerShell run as administrator, `New-ItemProperty -Path HKLM:\SYSTEM\CurrentControlSet\Control\FileSystem -Name LongPathsEnabled -Value 1 -PropertyType DWORD -Force`, then restart the PC.
>
> **Disk space on Windows.** The AMD voice engine runtime takes about 11 GB. While it installs, a temporary cache holds a second copy of every download, so keep at least 20 GB free.
>
> **If the install fails.** A new install is **best-effort with an automatic CPU fallback** — if any AMD step fails, the bootstrap completes a working **CPU** install instead of erroring (it records `.accelerator-fallback.json` and the app reports it's running on CPU). When the setup script, a Pinokio update or the container's own update changes a working AMD runtime and fails before PyTorch changes, it stops and leaves the runtime as it was. A failure after the new PyTorch is installed also keeps the runtime; update again to finish.

> **Upgrading an existing install?** A venv is bound to its Python, so a pre-3.12 (e.g. 3.11) venv can't be upgraded in place — the app detects the mismatch and asks you to reinstall fresh. Delete the old venv (`server/tts-sidecar/.venv`) and re-bootstrap; **your books and designed voices are safe** (they live in your library folder, not in the venv). By default that folder is inside the Castwright folder, so don't delete the Castwright folder.

> **Note for Linux deployers**: validated on Ubuntu 24.04+. The same scripts should work on any glibc Linux with `bash`, `curl`, and the prereqs above. 22.04 was previously listed; it is no longer validated, because its archive ffmpeg (4.4) sits below the 6.0 support floor. Snap-installed ffmpeg sometimes ends up at `/snap/bin/ffmpeg` instead of `/usr/bin/ffmpeg`; if `which ffmpeg` returns empty after `apt install`, prepend `/snap/bin` to your PATH.

---

## Install — Pinokio (one click)

If you use [Pinokio](https://pinokio.computer), Castwright installs with no terminal
and no system prerequisites — Pinokio provisions its own Python 3.12 + ffmpeg + Node.

1. Open the Pinokio browser and paste the Castwright repo URL:
   `https://github.com/dudarenok-maker/Castwright`.
2. Click **Install**. Pinokio builds the latest published release, provisions the
   Python voice engine (~2.5 GB PyTorch) plus `ffmpeg` and `mkcert`, generates the
   local LAN certificate, and configures the app — one click, ~10–20 min.
3. Click **Start**. During the ~1–2 minute warmup the menu shows a **Terminal** tab so
   you can watch progress; once the server is up it flips to **Open Web UI** and selects
   it automatically. The first launch runs the in-app setup wizard (GPU detect + one-time
   Kokoro voice-model download) — identical to the native installers.

> **Phone & tablet work out of the box under Pinokio (v1.13.0+).** Because the
> installer provisions `mkcert` and the LAN certificate for you, Start comes up on
> **HTTPS `:8443`** and pairs devices automatically — no extra steps. The **Open Web UI**
> tab opens `https://localhost:8443` on the desktop; scan the pairing QR from a phone to
> add it (install the mkcert root CA on the phone once — see
> [Mobile + tablet access](#mobile--tablet-access-over-lan-https)). If `mkcert` can't be
> provisioned, Start still comes up on loopback `http://localhost:8080` rather than
> failing. The friendly `castwright.local` hostname stays opt-in (`npm run start:lan`);
> the Pinokio default pairs via the LAN-IP QR.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/installing-castwright/pinokio-setup-wizard-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/installing-castwright/pinokio-setup-wizard.png">
  <img alt="The Setup Wizard overview a Pinokio install lands on after first launch" src="images/installing-castwright/pinokio-setup-wizard.png">
</picture>

Update anytime via the **Update** menu (rebuilds from the newest published release).
**Stop** cleanly tears down the server + voice engine; **Reset** rebuilds from scratch
(your books and designed voices in the workspace are preserved).

---

## Install — Windows

Open PowerShell in the extracted folder, then run:

```powershell
# 1. Install Node deps (root + server).
npm ci
npm --prefix server ci

# 2. Set up the voice engine (Python 3.12; installs PyTorch ~2.5 GB or more).
#    Run from the Castwright folder. The script finds your graphics card.
#    To use the CPU instead, run this first (it lasts until you close the window):
#      $env:ACCELERATOR = "cpu"
#    If it stops part way, delete server\tts-sidecar\.venv and run it again.
node server\tts-sidecar\scripts\bootstrap-venv.mjs py -3.12

# 3. Fetch the Kokoro TTS weights (~1.1 GB, one-time download).
#    Option A — in-app: start the app first, then Admin → Model Manager → Kokoro → Install (no terminal needed).
#    Option B — terminal:
cd server\tts-sidecar
powershell -ExecutionPolicy Bypass -File scripts\install-kokoro.ps1
cd ..\..

# 4. Configure server.
copy server\.env.example server\.env
# Open server\.env and edit WORKSPACE_DIR to a writable folder where your
# audiobooks will live (e.g. C:\Users\you\Documents\audiobooks).

# 5. Run.
npm run start:prod
```

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/installing-castwright/02-install-windows-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/installing-castwright/02-install-windows.png">
  <img alt="The Setup Wizard's Voice step — the shared voice-engine runtime plus the per-book engine recommendation" src="images/installing-castwright/02-install-windows.png">
</picture>

Open `http://localhost:8080` in your browser. If you have `mkcert` installed (see [Mobile + tablet access](#mobile--tablet-access-over-lan-https)), Castwright uses `https://localhost:8443` instead. The `[READY]` line in the terminal shows which one.

To stop: `npm run stop:prod` in the same folder.

---

## Install — macOS

Open Terminal in the extracted folder, then run:

```bash
# 1. Install Node deps.
npm ci
npm --prefix server ci

# 2. Set up the voice engine (Python 3.12; installs PyTorch ~2.5 GB or more).
#    Run from the Castwright folder. Apple Silicon is found automatically.
#    To set up for the CPU only, put ACCELERATOR=cpu in front of the command.
#    If it stops part way, delete server/tts-sidecar/.venv and run it again.
node server/tts-sidecar/scripts/bootstrap-venv.mjs python3.12

# 3. Fetch the Kokoro TTS weights (~1.1 GB).
#    Option A — in-app: start the app first, then Admin → Model Manager → Kokoro → Install (no terminal needed).
#    Option B — terminal:
cd server/tts-sidecar
bash scripts/install-kokoro.sh
cd ../..

# 4. Configure server.
cp server/.env.example server/.env
# Open server/.env and edit WORKSPACE_DIR. Write the full path, for example
# /Users/you/Documents/audiobooks. `~` doesn't work here.

# 5. Run.
npm run start:prod
```

> **Apple Silicon TTS device**: no configuration needed — the sidecar auto-detects
> the GPU (`mps`) and falls back to CPU. To force a specific device, set
> `QWEN_DEVICE=cpu` (or `mps`) in `server/.env`.
>
> **Which voice engine to use on a Mac.** All three local engines run on one. On an M5 Pro
> with 64 GB, Qwen made a chapter of 3 min 47 s in 1 min 44 s. Qwen makes 4 sentences at a
> time on a Mac instead of 32: about as fast there, with less memory. You can change this with `QWEN_BATCH_SIZE` in `server/.env`. See
> [Castwright on a Mac](Castwright-on-a-Mac).

Open `http://localhost:8080` in your browser. If you have `mkcert` installed (see [Mobile + tablet access](#mobile--tablet-access-over-lan-https)), Castwright uses `https://localhost:8443` instead. The `[READY]` line in the terminal shows which one.

To stop: `npm run stop:prod`.

> **Gatekeeper note**: macOS may prompt that downloaded binaries (`python`, `ffmpeg`, sidecar `.dylib`s) are from an "unidentified developer." Allowing them once via System Settings → Privacy & Security is expected; this release zip is not codesigned.

---

## Install — Linux

Open a terminal in the extracted folder, then run:

```bash
# 1. Install Node deps.
npm ci
npm --prefix server ci

# 2. Set up the voice engine (Python 3.12; installs PyTorch ~2.5 GB or more).
#    Run from the Castwright folder. The script finds your graphics card with lspci.
#    NVIDIA card but no lspci, or WSL: put ACCELERATOR=nvidia in front of the command.
#    To use the CPU instead, put ACCELERATOR=cpu in front of the command.
#    If it stops part way, delete server/tts-sidecar/.venv and run it again.
node server/tts-sidecar/scripts/bootstrap-venv.mjs python3.12

# 3. Fetch the Kokoro TTS weights (~1.1 GB).
#    Option A — in-app: start the app first, then Admin → Model Manager → Kokoro → Install (no terminal needed).
#    Option B — terminal:
cd server/tts-sidecar
bash scripts/install-kokoro.sh
cd ../..

# 4. Configure server.
cp server/.env.example server/.env
# Open server/.env and edit WORKSPACE_DIR. Write the full path, for example
# /home/you/Documents/audiobooks. `~` doesn't work here.

# 5. Run.
npm run start:prod
```

Open `http://localhost:8080` in your browser. If you have `mkcert` installed (see [Mobile + tablet access](#mobile--tablet-access-over-lan-https)), Castwright uses `https://localhost:8443` instead. The `[READY]` line in the terminal shows which one.

To stop: `npm run stop:prod`.

---

## Docker (Linux)

Run Castwright on a Linux server in a container. It works with an NVIDIA card, an
AMD card (experimental) or no graphics card. Ollama is optional. You don't need
the release zip, Node, Python or ffmpeg. The image starts with version 1.19.0.

Tested with Docker Desktop and an NVIDIA card. A native Linux host with a GPU is
not confirmed yet. If you run one, please
[tell us how it goes](https://github.com/dudarenok-maker/Castwright/issues).

The image is small: about 150 MB to download and 440 MB on disk. The rest is
downloaded in the setup wizard, when you choose it, and stays on your disk.

### What you need

- **Docker Engine 28 or newer.** Older ones let your local network reach a port
  meant for this machine only. Check with `docker version --format '{{.Server.Version}}'`.
- **Docker Compose 2.24.4 or newer.** The override files use `!reset`.
- **For an NVIDIA card, the NVIDIA Container Toolkit.**
- **Disk space** for the voice engine runtime, plus voices and models:

  | Card | Runtime on disk | Free space to have while it installs |
  |---|---|---|
  | NVIDIA | about 8 GB | about 16 GB |
  | AMD | about 19 GB (about 20 GB with Coqui) | about 38 GB |
  | None (CPU) | about 2 GB | about 4 GB |

### Install and start

```bash
mkdir castwright && cd castwright
curl -fLO https://github.com/dudarenok-maker/Castwright/releases/latest/download/docker-compose.yml
```

The image and the compose files appear some time after the release itself. If a
download answers "404", try again later.

Before the first start, make a `.env` file next to the compose file. The app runs
as `PUID` and `PGID` (both `1000` unless you set them), so set them to your own
numbers, from `id -u` and `id -g`, **before the first start**:

```
PUID=1000
PGID=1000
# To run the bundled Ollama as a second container:
COMPOSE_PROFILES=ollama
```

Then start it, with the command for your machine.

```bash
# NVIDIA card
docker compose up -d
```

For a machine without a graphics card, or with an AMD card, see the sections
below.

Open `http://localhost:8080`. From another computer, tunnel in first, then open
the same address there:

```bash
ssh -L 8080:localhost:8080 <server>
```

### What the setup wizard downloads

The app stays locked until the voice engine, ffmpeg, a voice and analysis are
ready.

| Step | Download or size |
|---|---|
| Voice engine runtime | the version for your card; sizes on disk are in the table above |
| ffmpeg | about 50 MB to download |
| Kokoro voice | about 330 MB |
| Qwen3-TTS voice (needs a graphics card) | about 5 GB |
| Coqui XTTS voice | about 1.8 GB |
| Analysis model (bundled Ollama) | depends on the model you pick |

If you later add or change a graphics card, the wizard and the Model Manager
offer **Rebuild**, which downloads the runtime again. Your models and voices are
kept.

To remove a model from the bundled Ollama, use the command line. The app's Remove
button only works when Ollama is on the same machine as Castwright.

```bash
docker compose exec ollama ollama rm <model>
```

### Without a GPU

Kokoro runs on the CPU. Qwen3-TTS needs a graphics card.

```bash
curl -fLO https://github.com/dudarenok-maker/Castwright/releases/latest/download/docker-compose.cpu.yml
docker compose -f docker-compose.yml -f docker-compose.cpu.yml up -d
```

Use the same `-f` options every time you run `docker compose`, updates included.

### AMD graphics card (experimental)

This has not been tried on an AMD card yet. It passes `/dev/kfd` and `/dev/dri`
to the containers, and uses Ollama's ROCm image. The host needs AMD's `amdgpu`
driver 30.10.0 to 31.40.1, and a card from
[AMD's list](https://rocm.docs.amd.com/en/docs-7.14.1/compatibility/compatibility-matrix.html)
(RX 6000 cards are not on it, but may work). RX Vega 56/64, Radeon VII and the
graphics in older Ryzen chips run on the CPU.

```bash
curl -fLO https://github.com/dudarenok-maker/Castwright/releases/latest/download/docker-compose.amd.yml
docker compose -f docker-compose.yml -f docker-compose.amd.yml up -d
```

Use the same `-f` options every time you run `docker compose`, updates included.

### Your own Ollama, or another server

You can use an Ollama you already run, or Gemini with an API key, instead of the
bundled one. Leave `COMPOSE_PROFILES=ollama` out of `.env`. For Ollama, put its
address in `.env` and run `docker compose up -d` again (with your `-f` options):

```
# Ollama on this machine
OLLAMA_URL=http://host.docker.internal:11434
# or on another computer
# OLLAMA_URL=http://<address>:11434
```

An Ollama on this machine must listen on more than `127.0.0.1` (set its
`OLLAMA_HOST`), or the container cannot reach it. Ollama has no login, so keep
port 11434 closed to your network with the firewall. With the LAN file below,
leave `OLLAMA_URL` unset for an Ollama on this machine: it is found at
`127.0.0.1`.

That command recreates the container, so let any install in progress finish
first.

If you have been using the bundled Ollama, stop and remove its container (with
your `-f` options). Its downloaded models stay on disk.

```bash
docker compose --profile ollama rm -sf ollama
```

### Where your data lives

- Models, the voice engine runtime, ffmpeg, settings and saved keys are in the
  `/data` Docker volume.
- Books are in the library folder, `./castwright-workspace` next to the compose
  file. So are your paired phones and tablets, in the file `device-tokens.json`.
  To use another folder, set `CASTWRIGHT_WORKSPACE` in `.env`, for example
  `CASTWRIGHT_WORKSPACE=/srv/audiobooks`. That is the only way to choose the
  library folder.
- An existing folder must be writable by `PUID` and `PGID`.
- If you set an export sync folder in the app, put it under `/workspace`. Files
  anywhere else are lost at the next update.

### Back up

Back up two things: your library folder, which holds your books and paired
devices, and the `/data` volume, which holds your settings and saved keys. This
copies the volume to a file in the current folder, without the runtime (the
wizard can install it again):

```bash
docker compose stop
docker run --rm -v castwright_castwright-data:/data -v "$PWD":/backup ubuntu:24.04 sh -c '
  f=/backup/castwright-data.tar.gz
  touch "$f" && chmod 600 "$f" &&
  tar czf "$f" --exclude=./venv -C /data . &&
  chown "$(stat -c %u:%g /backup)" "$f"'
docker compose start
```

Only the owner of the current folder can read the file. Keep it private: it
contains your keys. Keep the library folder private
too, because of `device-tokens.json`.

### Restore

Put your library folder back first. Then, in the folder with the compose file and
`castwright-data.tar.gz`, restore the archive into an empty `/data` volume, with
the app stopped. If an old volume is there, empty it first: run
`docker compose down`, then `docker volume rm castwright_castwright-data`.

```bash
docker compose stop
# Makes the volume if it is missing, so that "Remove" can delete it later.
docker compose create
docker run --rm -v castwright_castwright-data:/data -v "$PWD":/backup ubuntu:24.04 \
  tar xzf /backup/castwright-data.tar.gz -C /data
docker compose up -d
```

Use your `-f` options with `docker compose`, as before. The backup leaves out
the voice engine runtime and the bundled Ollama's models, so the setup wizard
installs the runtime again. The analysis model is downloaded again only if the
bundled Ollama's own volume is gone too, for example on a new computer.

### Security

Local mode has no login, so it is published to this machine only. Do not change
`127.0.0.1` to `0.0.0.0`.

In both local and LAN mode, a reverse proxy or tunnel on the same host counts as
"this computer" and is let in without a token. Give the proxy its own login.

### Update

Download the compose files you use again, then:

```bash
docker compose pull
docker compose up -d
docker image prune
```

The last command removes old images. The in-app updater is off in a container.

If a new image needs different voice engine packages, the app updates the runtime
by itself at start and shows the progress. If Python itself changed, it asks you
to **Rebuild**.

### Remove

```bash
docker compose --profile ollama down -v --rmi all
```

This also removes the bundled Ollama and its models, if you ever used it.

`-v` deletes your models, the voice engine runtime, ffmpeg, settings and saved
keys. It never deletes your books or your paired devices, which are in the
library folder. Delete the library folder yourself if you no longer want them. To
keep the books and remove the pairings, delete `device-tokens.json` from it.

### Phones and tablets

The LAN file serves HTTPS on port 8443 with device pairing. It uses the host's
network, so it works on Linux only. Ports 8443 and 9000 must be free. With the
bundled Ollama, port 11434 must be free too: stop an Ollama that already runs on
the host, or use that one instead. Allow 8443 through the host's firewall.

```bash
curl -fLO https://github.com/dudarenok-maker/Castwright/releases/latest/download/docker-compose.lan.yml
docker compose -f docker-compose.yml -f docker-compose.lan.yml up -d
```

With an AMD card or no graphics card, add that file's `-f` option too. Use the
same `-f` options every time you run `docker compose`, updates included.

Start pairing on the server itself, or from another computer through a tunnel:

```bash
ssh -L 8443:localhost:8443 <server>
```

Then open `https://localhost:8443`. To use the web app on a phone, download the
certificate from `https://<server>:8443/cert/root.crt` and install it there. The
app may mention `npm run install:cert-mobile`; that command does not exist in a
container.

---

## Try the demo book

The app ships with a generate-able demo — **The Coalfall Commission** (an original
Castwright work). On the books-library empty state or the upload screen, click
**"try a sample book"** to load it into your workspace with its full 13-character
cast already designed, then **Generate** to hear it.

The designed voices are **Qwen** (the flagship per-character engine), so generating
the demo as designed needs the Qwen model installed (Model Manager → install Qwen)
on a GPU. Every character also carries a **Kokoro** fallback preset, so the demo
still generates with a full cast on a box without Qwen — just less bespoke. No audio
ships in the bundle; the demo runs the real pipeline locally.

---

## Troubleshooting

Short version — the full version lives on the [Troubleshooting](Troubleshooting) wiki page.

- **"ffmpeg not found on PATH"** — confirm with `ffmpeg -version`; prepend its directory to PATH if it's installed but not found.
- **Port :8080 already in use** — in production the server now auto-shifts to the next free port (8080→8081→…, and likewise 8443→… for HTTPS) instead of dying, so this usually resolves itself; to force a specific port, `npm run stop:prod` then retry, or override for one run via `PORT=8081 npm run start:prod`.
- **Sidecar fails to load Kokoro** — usually an interrupted weights download; re-run `install-kokoro.sh` / `install-kokoro.ps1`.
- **A voice model download stalls** — set `HF_HUB_DISABLE_XET=1` in `server/.env`, restart, and download again. It turns off the newer Hugging Face download path.
- **Qwen fails to load after someone ran `pip uninstall qwen-tts`** — that deletes files of `qwen-tts-hf`, and Repair cannot fix it. Run `-m pip install --force-reinstall --no-deps qwen-tts-hf==0.1.1.post1` with the voice engine's Python, then restart. In an installed release, from the install folder, that Python is `venv\Scripts\python.exe` (Windows) or `venv/bin/python` (macOS / Linux). In a source checkout (including Pinokio), from the Castwright folder, it is `server\tts-sidecar\.venv\Scripts\python.exe` or `server/tts-sidecar/.venv/bin/python`.
- **Kokoro runs on the CPU although you have an NVIDIA card** — usually a voice engine that was set up by hand. See [the fix](Troubleshooting#kokoro-runs-on-the-cpu-although-you-have-an-nvidia-card).
- **GPU not detected** — sidecar falls back to CPU and logs it; check driver/CUDA versions (NVIDIA), confirm `device=mps` in the log (Apple Silicon), or check for `.accelerator-fallback.json` (AMD preview: update the driver; a folder path that is too long or a card without ROCm files also causes it; if speech hangs on a built-in Radeon and stays hung, restart the PC).
- **"Cannot find module '../../dist/index.html'"** — the release zip ships `dist/` pre-built; re-extract if it's missing.
- **Analysis fails immediately — "Gemini … returned an empty response"** — Gemini's recitation filter blocked a copyrighted-book chapter; switch to `GEMINI_MODEL=gemma-4-31b-it` or go fully local in Admin → Model Manager.

See [Troubleshooting](Troubleshooting) for the full symptom → fix table.

---

## Configuration

The server reads `server/.env` (copied from `server/.env.example` in the install
steps above). All knobs have safe defaults — set only what you need.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/installing-castwright/03-configuration-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/installing-castwright/03-configuration.png">
  <img alt="The Setup Wizard's Defaults step — voice engine, voice model, analysis model, and theme" src="images/installing-castwright/03-configuration.png">
</picture>

**Analyzer**

- **Analyzer engine** — choose **Local Ollama** or **Gemini API** in Admin → Model Manager
  (defaults to **Local Ollama**). `GEMINI_API_KEY` is required when Gemini API is chosen. With a
  key set, the analyzer also falls back to Gemini when Ollama cannot be reached, unless **Analyzer fallback** in
  Advanced settings is set to something else.
- `GEMINI_MODEL` — the Gemini model id; plus per-model `GEMINI_RPM_*` /
  `GEMINI_TPM_*` / `GEMINI_RPD_*` rate caps (see `server/.env.example`).
- `ANALYZER_PHASE0_MODEL` / `ANALYZER_PHASE1_MODEL` /
  `ANALYZER_PHASE1_MIN_LAG_CHAPTERS` — optional two-model analyzer (cast
  detection + sentence attribution in parallel). Set both phase vars to enable.

**Generation & TTS**

- `WORKSPACE_DIR` — where your per-book library lives (set this to a writable
  folder).
- `GEN_WORKERS` — how many chapters synthesise at once (default `2`).
- `SEG_CAPACITY_ADMISSION` — default **on**: measured-VRAM capacity admission
  with multi-GPU device steering (see Advanced Settings §9). Set to `0` to opt
  out and run heavy GPU ops one at a time (a simple serialized fallback).
  `GPU_RESERVE_MB` (default `500`) caps the per-card VRAM safety cushion held
  back from admission.
- `PRELOAD_COQUI` — `0` (default; Coqui loads on demand) or `1`.
- `QWEN_BATCH_SIZE` (default `32`, or `4` on a Mac) and `QWEN_ATTN_IMPL` (default
  `sdpa`) — Qwen tuning knobs.
- `AUDIO_LOUDNORM_ENABLED` — `true` (default; two-pass EBU R128 at
  -16 LUFS / 11 LU / -1.5 dBTP) or `false` to opt out.

**LAN / companion access** _(defaults changed in v1.13.0)_

- `LAN_HTTPS` — serves over mkcert-backed HTTPS on `:8443`, bound on all interfaces
  (phone/tablet web + the Android companion). **On by default in production** (any
  `npm run start:prod` / native installer / Pinokio) — set `LAN_HTTPS=0` to opt out and
  serve plain `http://localhost:8080` instead. `1` forces it on (e.g. under `npm run dev`,
  which is otherwise plain-HTTP). If the LAN certificate is missing the server **degrades
  to loopback HTTP with a one-command-fix hint** — it no longer refuses to start (the old
  `LAN_HTTPS=1` "won't start without a cert" behaviour is gone).
- `LAN_AUTH_TOKEN` — the shared pairing secret guarding `/api` + `/workspace` (and used by
  the companion). **You no longer need to set this by hand:** when LAN is on and no token
  is set, the server auto-generates one on first boot and persists it outside the release
  folder, so it survives upgrades and devices don't re-pair. Set it explicitly only if you
  want a known fixed value (e.g. for scripted setups); an explicit value always wins.
- `npm run start:lan` — still available for the **explicit** LAN profile: it additionally
  advertises the friendly `castwright.local` mDNS hostname and runs the privileged `:443`
  port-forwarder. The bare production default gives HTTPS `:8443` + IP-based pairing QR
  without those extras.

## Setting up the analyzer

The install bundle ships Kokoro weights for TTS only — the analyzer needs either a local Ollama daemon or a Gemini API key. The default engine is **Local Ollama** (set in Admin → Model Manager); if no Ollama daemon is reachable, the analyzer falls back to the Gemini free tier when a key is configured, unless **Analyzer fallback** in Advanced settings is set to something else.

The first-run wizard's **Analysis** step sets this up in-app — local-first, with **Local via Ollama** presented first (list and pull a model without leaving the app) and **Online via Gemini** as the peer option:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/installing-castwright/setup-analysis-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/installing-castwright/setup-analysis.png">
  <img alt="The Setup Wizard's Analysis step — local-first analyzer setup with Ollama or Gemini" src="images/installing-castwright/setup-analysis.png">
</picture>

**Option A — Ollama (private, fully on-device).** Set it up from the Admin → Model Manager view in the running app:

1. Start the app (`npm run start:prod`), open **Admin → Model Manager**.
2. Install Ollama. On Windows and macOS, click **Install Ollama**. On Linux, copy the command that the card shows, run it in a terminal on the computer that runs Castwright, then press **Check again**.
3. Click **Pull model** and pick e.g. `qwen3.5:4b` (~2.5 GB).
4. **Admin → Model Manager → Defaults for new books → Analysis model** → pick the pulled model. Save.

Or the manual path: install Ollama from <https://ollama.com>, `ollama pull qwen3.5:4b`, then set the model in the Model Manager. On macOS, also run `brew services start ollama` so the daemon starts on login and survives reboots (registers a launchd login item).

**Option B — Gemini (cloud, free tier).** Get a key by following [Getting a Gemini API Key](Getting-a-Gemini-API-Key), then paste it into **Admin → Model Manager → Server configuration → Gemini API key**. Engine selection follows from the model picker — pick any Gemini model in **Admin → Model Manager → Defaults for new books → Analysis model**. Save. The key persists to your per-user settings file `~/.castwright/user-settings.json` (plaintext, same trust model as `server/.env`).

**Option C — Pipelined two-model split.** For long books: Phase 0 (cast detection) runs on Gemma while Phase 1 (sentence attribution) runs on Gemini Flash in parallel, hitting independent rate-limit buckets so effective quota nearly doubles. Configure under **Admin → Model Manager → Two-model analyzer split (advanced) → Phase 0 model + Phase 1 model + Min-lag chapters** (default 10), or set `ANALYZER_PHASE0_MODEL` / `ANALYZER_PHASE1_MODEL` / `ANALYZER_PHASE1_MIN_LAG_CHAPTERS` in `server/.env`.

> **Chinese or Japanese books need a capable analyzer model.** CJK attribution
> depends on the analyzer model more than English does, and there's no
> automatic per-language routing — the model you pick applies to every book.
> For a `zh`/`ja` book, choose a strong **local Qwen** analyzer model (set the
> phase-0/phase-1 model above, or `ANALYZER_PHASE0_MODEL` / `ANALYZER_PHASE1_MODEL`)
> rather than a lightweight cloud default; a weak model can attribute CJK
> dialogue poorly enough to trip the attribution-drift safety net and refuse
> the run. Both Coqui XTTS (`zh-cn`/`ja`) and Qwen render CJK once analysed.
> See [Multi-language Support](Multi-language-Support).

## Voice engines: standard vs optional

Castwright ships three **standard** voice engines that install automatically with the Python sidecar:

| Engine | Profile | What it does |
|---|---|---|
| **Kokoro** (default) | all boxes | High-quality preset-catalogue TTS; warms on demand (no longer eager-loaded by default — opt in with `PRELOAD_KOKORO=1`); ~1.1 GB weights. |
| **Qwen3-TTS** | GPU only (NVIDIA / AMD) | Per-character bespoke voice design from the cast persona. `qwen-tts-hf` (the Transformers 5 build of `qwen-tts`) is included in `requirements/nvidia-cuda.txt` and `requirements/amd-rocm.txt`, so the setup script installs it on an NVIDIA or AMD computer. Weights (~2.5 GB) are fetched separately (see below). |
| **Whisper ASR** | all boxes | Speech-to-text QA gate (`faster-whisper` ships in `requirements/base.txt`). Off by default (`SEG_ASR_ENABLED=0`); model weights are fetched on first ASR load. |

**Coqui XTTS v2** is an **optional add-on** (not in any requirements overlay). Install it from **Admin → Model Manager → Optional add-ons → Coqui → Install**. The in-app installer runs `pip install coqui-tts==0.27.5` constrained against `base.txt` to preserve the shared `transformers>=5.15.1,<5.16` lockstep; it also pulls `torchcodec` (present-only, required for `import TTS` to succeed on the CVE-pinned torch) and, for Chinese/Japanese synthesis, the extra text frontends `coqui-tts` doesn't (`pypinyin`, `cutlet`, `unidic-lite`). Existing Coqui installs from before this release are preserved across upgrades (pip-install never uninstalls).

> **Manual pip install note.** If you need to `pip install` a package into the sidecar venv by hand (e.g. a scripted / offline setup), always pass `-c server/tts-sidecar/requirements/base.txt` to stay within the shared `transformers>=5.15.1,<5.16` pin that keeps Qwen, Kokoro, and optional Coqui compatible.

## Installing Qwen3-TTS weights

On a GPU box the setup script installs the `qwen-tts-hf` Python package. The model weights (~2.5 GB) are a separate one-time download:

**Recommended — install in-app (no terminal).** Start the app, open **Admin → Model Manager**, and click **Install** on the Qwen card. It downloads the Base + VoiceDesign models in the background with live progress; when it finishes, new books default to Qwen. The CLI below is equivalent for scripted / offline / CI setups.

**CLI alternative.** From the extracted folder, with the sidecar venv already bootstrapped:

```sh
node server/tts-sidecar/scripts/install-qwen3.mjs
```

Cross-platform Node ESM — same command on Windows / macOS / Linux. Idempotent (pip is a no-op when already satisfied; the model download is a no-op when the Hugging Face cache already has the snapshot). Fetches the Base (synth) + VoiceDesign models into `server/tts-sidecar/voices/qwen/hf`. Add `--skip-design` to skip the VoiceDesign model (saves ~1.7 GB on machines that won't host the cast-review design step); add `--cpu` to force CPU-only torch on a box without a CUDA GPU.

**Optional — FlashAttention-2.** SDPA is the default attention impl and benchmarked at parity with FA2 on TTS-decode-bound workloads, so skipping FA2 costs nothing measurable. To opt in anyway (e.g. for a benchmark):

```sh
node server/tts-sidecar/scripts/install-qwen3.mjs --flash-attn
```

The installer checks any platform first: if `flash_attn` is already importable in the sidecar venv, it skips straight to telling you how to activate it — no reinstall attempt. Otherwise the path depends on your OS:

- **Windows** installs a prebuilt wheel, but that specific wheel's own build tag is `cp311 + torch-2.6 + cu124` — it can't load on the sidecar's actual **cp312 + torch 2.14.1 + cu132** stack, so the script **auto-skips** and Qwen runs on SDPA instead. A native wheel for the real stack is tracked separately (side-22, #1001).
- **Linux** attempts an unpinned `pip install flash-attn --no-build-isolation` build when the standalone NVIDIA CUDA Toolkit (`nvcc`) is on `PATH`; without the toolkit it skips cleanly rather than starting a doomed compile.
- **macOS** always skips — no FA2 path there.

When a compatible build is present (however it got there), activate it via `QWEN_ATTN_IMPL=flash_attention_2` in `server/.env`.

**Switch a book to Qwen3.** Start the app and go to **Admin → Model Manager → Defaults for new books → Voice engine** → "Local (free)" → **Voice model** → pick the Qwen3 entry. Save. For an existing book opened under Kokoro / Coqui, use the cast view's "Rebaseline the series" modal to design Qwen voices for the principal cast before regenerating.

**Disk + VRAM.** Qwen Base ~1 GB on disk, Base + VoiceDesign together ~2.5 GB. At runtime Base resides at ~2 GB VRAM during synth and VoiceDesign loads transiently during a design (~4–5 GB on top of Base, freed on idle or at the next synth). By default (`SEG_CAPACITY_ADMISSION` on) the sidecar reserves each op's measured VRAM footprint against a card's real free memory and steers across multiple GPUs, evicting a resident analyzer before a TTS load so an 8 GB GPU won't double-book against the analyzer (Advanced Settings §9); set `SEG_CAPACITY_ADMISSION=0` to opt out and run heavy GPU work one op at a time instead.

## Adding Coqui XTTS v2 (optional add-on)

Coqui XTTS v2 is not installed by default. To add it:

1. Start the app, open **Admin → Model Manager → Optional add-ons**.
2. Click **Install** on the Coqui card. The installer runs `pip install coqui-tts==0.27.5` against a sanitized `base.txt` constraints file (respecting the shared `transformers>=5.15.1,<5.16` pin — the earlier `ERROR: Constraints cannot have extras` abort is fixed), adds `torchcodec` plus the Chinese/Japanese text frontends (`pypinyin`, `cutlet`, `unidic-lite`), and fetches the model weights (~2 GB) in the background.
3. Once complete, go to **Admin → Model Manager → Defaults for new books → Voice model** → pick "Coqui XTTS v2". Save.

## Using Gemini for TTS (cloud, free tier)

The same Gemini key configured for the analyzer (see Option B above) doubles as the TTS provider when picked.

1. Get an API key by following [Getting a Gemini API Key](Getting-a-Gemini-API-Key) (Google account required), saved via **Admin → Model Manager → Server configuration → Gemini API key**.
2. **Admin → Model Manager → Defaults for new books → Voice engine** → "Gemini (cloud)".
3. **Voice model** → pick `gemini-3.1-flash-preview-tts` or `gemini-2.5-flash-preview-tts`. Save.

The key is stored plaintext in `~/.castwright/user-settings.json` (per-user, same trust model as `server/.env` for a single-user workspace). The env var `GEMINI_API_KEY` in `server/.env` still wins if both are set — useful for CI / scripted setups.

---

## Picking a chapter audio format

Chapter audio defaults to MP3 VBR V2. Two newer codecs are available per-book under **Listen view → metadata editor → Audio format** or in the export modal:

- **MP3** (default) — broadest player support; VBR V2.
- **AAC / M4A** — smaller files at equal perceived quality; `libfdk_aac` is auto-detected on the host ffmpeg with a graceful fallback to the native AAC encoder.
- **Opus** — best ratio at very low bitrates; ideal for streaming over LAN.

The `audioFormat` field is new on `BookStateJson` (default `'mp3'`) — existing books carry the default and need no migration. Export shapes mirror the codec: `aac-m4a-zip`, `opus-ogg-zip`, plus the existing `mp3-zip` + `mp3-folder` + `m4b-single`.

Loudness normalization (EBU R128, two-pass, targeting -16 LUFS / 11 LU / -1.5 dBTP) is **on by default** for every newly-rendered chapter. To opt out per server install, set `AUDIO_LOUDNORM_ENABLED=false` in `server/.env`. The Listen view's loudness report card surfaces measured LUFS / LRA / dBTP and flags drift between chapters.

---

## Mobile + tablet access over LAN HTTPS

The app drives on phone + tablet via LAN HTTPS using `mkcert` so iOS / Android trust the cert without browser warnings.

**As of v1.13.0 this is the default** — a production start already serves HTTPS on `:8443` across your LAN and auto-generates the pairing token, so you don't need `npm run start:lan`. What still needs a human, once per setup:

1. **Install `mkcert`** — `scoop install mkcert` (Windows), `brew install mkcert` (macOS), or `apt install mkcert` (Linux), then `mkcert -install`. **Pinokio does this for you**; native/manual installs need it present so the app can auto-provision the LAN certificate on first `npm run start:prod`. (If it's missing, the app runs on loopback HTTP instead of failing — install `mkcert` and restart to enable LAN.)
2. **Install the root CA on each mobile device once** (iOS: Settings → Profile downloaded → Install → trust; Android: Settings → Security → Install certificate). Grab the QR/URL from the running app's **Admin → LAN access** card, or run `npm run install:cert-mobile` to print the LAN URL + a terminal QR + per-OS steps. _(The companion app pins the CA itself and skips this — see below.)_
3. **Open the LAN URL on the device** and pair via the QR — lock icon, no warning.

> Prefer the friendly `https://castwright.local:8443` address (mDNS) and the `:443`
> port-forwarder? Run `npm run start:lan` instead of the bare default — that profile
> advertises them. For local HMR development, `npm run dev:lan` serves Vite + Node on
> `https://0.0.0.0:5173`/`:8443`.

---

## Android companion app

The native Flutter **Castwright** pairs to the server over the LAN and delta-syncs only the chapters that changed, for offline playback with background / lock-screen / Bluetooth / Android-Auto controls. It's a separate Flutter build from this server zip, but **each [GitHub Release](https://github.com/dudarenok-maker/Castwright/releases) attaches a ready-to-sideload `castwright-vX.Y.Z.apk`** (+ `.sha256`). To use it:

1. Have `mkcert` installed so the LAN certificate is provisioned (Pinokio does this
   automatically; native/manual — see the LAN-HTTPS step above).
2. **Just start the app** — `npm run start:prod` (or Start in Pinokio). As of v1.13.0,
   LAN HTTPS on `:8443` and the `LAN_AUTH_TOKEN` are both **on by default and
   auto-generated**, so there's nothing to edit in `server/.env`. _(You can still pin a
   fixed `LAN_AUTH_TOKEN` there for scripted setups, or set `LAN_HTTPS=0` to turn LAN off;
   an explicit token always wins over the auto-generated one.)_
3. The pairing values are served at `GET /api/export/lan` (`{ urls, protocol: "https", token, caFingerprint }`) — this is what the pairing QR encodes.
4. In the app: **Pair a device** → scan the pairing QR or enter the server URL (`https://<lan-ip>:8443`, or the friendly `https://castwright.local` under the `npm run start:lan` profile), access token, and CA fingerprint. The app pins the CA itself, so — unlike the mobile *web* UI — **you do not install the root CA on the phone**.

Build/sideload instructions for the app live in [`apps/android/README.md`](https://github.com/dudarenok-maker/Castwright/blob/main/apps/android/README.md); the full design is [`docs/features/188-android-companion-app.md`](https://github.com/dudarenok-maker/Castwright/blob/main/docs/features/188-android-companion-app.md).

---

## Updating

First check which kind of install you have:

- **Pinokio:** press **Update** in Pinokio. The rest of this section isn't for you.
- **Docker:** see [Update](#update) in the Docker section.
- **A releases install:** the folder holds a `.current-version` file and a `releases` folder with at least one `vX.Y.Z` folder in it (such as `v1.18.0`), and no `server` folder next to them. Update in the app, as described just below.
- **One plain folder:** there is a `server` folder right inside it. This is what the Install steps in this guide make. The app can't update itself there. Follow [Updating a plain folder](#updating-a-plain-folder). An empty `releases` folder in it is left over from an update that failed.

If you had a plain folder, updated it in the app and then saw an empty library, your books are still where they were, so don't delete anything. Follow [Updating a plain folder](#updating-a-plain-folder) and use the top folder (the one with `server` in it) as the old folder. In step 1, don't write down the path the app shows now; work it out as step 5 describes.

In a releases install, upgrading is one click in the app: open **Account → Application updates**, pick
the new `castwright-vX.Y.Z.zip`, confirm the version delta, and the app stages,
validates, swaps, reinstalls dependencies, migrates your book data (with an
automatic backup first), and restarts itself. No terminal commands.

This works because Castwright uses a **versioned-directory layout**: each release
lives in its own `releases/vX.Y.Z/` folder, a stable `launch.mjs` at the install
root always runs the current one, and your data lives in shared siblings outside
the release folders. An upgrade extracts the new release into a *fresh* folder and
only flips a pointer once it's ready — the running version is never touched, so a
failed upgrade just keeps running the previous one.

```
<install>/
  launch.mjs            <- start the app from here (shortcut / start-app.bat points at it)
  .current-version      <- e.g. "1.7.0"
  releases/vX.Y.Z/      <- the code (one extracted zip per release)
  workspace/            <- your library (books, voices)
  venv/  models/kokoro/ <- shared Python venv + Kokoro weights
  logs/  .run/
```

Your account settings live in `~/.castwright/user-settings.json` (outside any
install folder) and carry over automatically; copy your old `server/.env` into
`releases/vX.Y.Z/server/.env` if you set custom keys.

### From 1.16 on Windows with an NVIDIA card

These steps are for an install folder that contains `releases` and `venv`.

Version 1.16's updater can't replace the voice engine's packages on Windows with an NVIDIA card. One command makes it skip a step it doesn't need, and after that you can update in the app as usual. This also works if an update has already failed.

We tested this from 1.16.0. On 1.15 or older, use the manual steps below instead; we haven't tested those from 1.15 or older.

1. Restart the computer, and don't open Castwright until step 3.
2. Open Windows PowerShell in the install folder (the one that contains `releases` and `venv`) and run:

   ```powershell
   if (-not (Test-Path venv\.req-hash)) { (Get-Content venv\.venv-stamp.json | Out-String | ConvertFrom-Json).reqHash | Set-Content venv\.req-hash }
   ```

3. Start Castwright and update to 1.18.0 with [`castwright-v1.18.0.zip`](https://github.com/dudarenok-maker/Castwright/releases/tag/v1.18.0). If Qwen didn't work before this, it still won't on 1.18.0; the next step repairs it.
4. Update to the newest version.

If the update to 1.18.0 still stops, use the manual steps below. This can happen if version 1.15 or older first set up your voice engine.

### Manual fallback (any version)

These steps are for an install folder that contains `releases` and `venv`.

The in-app flow is just orchestration — you can always swap by hand. Put `castwright-vX.Y.Z.zip` in the install folder and replace `X.Y.Z` below with the new version.

1. Restart the computer, and don't open Castwright until step 5.
2. Extract the zip into `releases` and name the new folder `releases/vX.Y.Z`.
3. Install the app's packages in that folder.
4. From the install folder, update the voice engine's packages. Don't skip this step: the app does not do it by itself when it starts.
5. Write the new version to `.current-version` and start the app.

Run the lines below one at a time, and stop at the first error. The old version stays current until `.current-version` changes. If the voice engine step stops halfway, run it again before you go back to the old version.

Windows (PowerShell), from the install folder:

```powershell
Expand-Archive castwright-vX.Y.Z.zip releases
Rename-Item releases\castwright-vX.Y.Z vX.Y.Z
Set-Location releases\vX.Y.Z
npm ci
npm --prefix server ci
Set-Location ..\..
$env:SIDECAR_VENV_DIR = "$PWD\venv"
node releases\vX.Y.Z\server\tts-sidecar\scripts\bootstrap-venv.mjs python
Set-Content .current-version X.Y.Z
node launch.mjs
```

macOS / Linux, from the install folder. We haven't tested these commands.

```bash
unzip castwright-vX.Y.Z.zip -d releases
mv releases/castwright-vX.Y.Z releases/vX.Y.Z
(cd releases/vX.Y.Z && npm ci && npm --prefix server ci)
SIDECAR_VENV_DIR="$PWD/venv" node releases/vX.Y.Z/server/tts-sidecar/scripts/bootstrap-venv.mjs python3
echo X.Y.Z > .current-version
node launch.mjs
```

Your `workspace/` and `models/` are untouched. `venv/` is updated in place.

### Updating a plain folder

A plain folder is one where you extracted the zip and ran the Install steps right there. It has a `server` folder inside. You set up the new version in a new folder and keep your library.

> **Don't delete the old folder until you have done step 8.** Your books may be inside it.

1. **Note where your library is, then stop the old Castwright.** While the old version is still running, open it on the same computer at a `localhost` address (`http://localhost:8080`, or `https://localhost:8443`), because other addresses shorten the path to `~\...`. Go to **Account → Workspace** and write down **Active workspace root** (the full path of your library) and **Source**. If Source is `override` and the **Workspace directory override** box holds a path that doesn't start with a drive letter or `/`, replace it with the full path you wrote down and save. Then open a terminal in the old folder and run `npm run stop:prod`.
2. **Extract the new zip into a new folder**, not over the old one. Keep the old folder until the new one works.
3. **Set up the new folder.** Check the Prerequisites at the top of this page, because a new version can need newer software. Then do steps 1 to 3 of the Install section for your system: [Windows](#install--windows), [macOS](#install--macos) or [Linux](#install--linux). For Kokoro in step 3, use the terminal command (Option B), or install it in the app after step 6. Don't start the app yet.
4. **Instead of Install step 4, copy your old settings.** Copy `server/.env` from the old folder into the `server` folder of the new one. Only if you are updating from v1.18.0 or older: if the old folder has a `server/handoff` folder, copy that too, before you start the new version. It holds analysis progress, and without it a half-analysed book has to be analysed again. From v1.19.0, progress is kept in your library, so don't copy that folder. On macOS, press Cmd+Shift+. in Finder to see `.env`.
5. **Tell the new version where your library is.** If Source in step 1 was `override`, you chose the folder in the app. That choice carries over by itself, so go to step 6. Otherwise open the new `server/.env` in a text editor, find the line that starts with `WORKSPACE_DIR=` and set it to the full path you wrote down, for example `WORKSPACE_DIR=C:\Castwright\castwright-workspace`. Add the line if it isn't there. Without this, the new version can open an empty library.

   If you couldn't open the old version, or you already updated a plain folder inside the app, work the path out from the line in the old `server/.env`:
   - `../castwright-workspace`, or no line: the `castwright-workspace` folder inside the old folder.
   - `../audiobook-workspace` (the default up to v1.15.0): the `audiobook-workspace` folder inside the old folder.
   - A path starting with `~`: Castwright doesn't read `~` as your home folder. Your library is inside the old folder, under `server`, in a folder named `~` (for example `server/~/Documents/audiobooks`).
   - Any other path that doesn't start with a drive letter or `/`: it is counted from the old folder's `server` folder.
   - A full path: keep it.

   A folder you chose in the app carries over by itself. If it wasn't a full path, set the full path in **Account → Workspace** in the new version, then stop and start it.
6. **Start the new version.** Run `npm run start:prod` in the new folder and check that your books are there. If the library is empty, stop it and check step 5.
7. **Add the extras again.** If you used Coqui, install it again in **Admin → Model Manager**. Do the same for Qwen if its card says it isn't installed. Paired phones and tablets stay paired, because the pairing is kept in your library folder. One paired with version 1.15 or older needs pairing again, as does any device that can't get in.
8. **Before you delete the old folder, make sure your library isn't inside it.** Compare your library's full path with the old folder's path.

   > **You can lose your books here.** If your library is inside the old folder, deleting that folder deletes your books and voices.

   If it is inside, move it out first:
   - **You chose the folder in the app** (Source was `override`): in the new version, go to **Account → Workspace**, change the override to the full path where the library will be, and save. Then run `npm run stop:prod` in the new folder, move the library folder to exactly that path, and start Castwright.
   - **Otherwise:** run `npm run stop:prod` in the new folder, move the library folder, change `WORKSPACE_DIR` in the new `server/.env` to its new full path, and start Castwright.

   Check that your books are there. Only then delete the old folder.
