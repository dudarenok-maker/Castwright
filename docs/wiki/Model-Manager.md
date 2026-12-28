# Model Manager

**Model Manager** (`#/models`, reached via the **Open Model Manager** button
on [Admin](Admin)) is where every local model — TTS engines, the ASR model,
and the local analyzer — gets installed, updated, removed, and loaded or
unloaded from the GPU, all from one place. It's also where the settings that
used to live on the Account page now live: default engine per model kind,
the two-model analyzer split, TTS sidecar tuning, and server configuration.

## Device

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/model-manager/01-device-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/model-manager/01-device.png">
  <img alt="Device panel — detected GPU and VRAM" src="images/model-manager/01-device.png">
</picture>

The **Device** panel shows the GPU(s) detected on this machine and their
VRAM — this is what determines which engines are even offered (a CPU-only
box still runs Kokoro, and Coqui slowly; a GPU box can run Qwen/Coqui too).

## Installed models

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/model-manager/02-installed-models-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/model-manager/02-installed-models.png">
  <img alt="Installed models — Standard group" src="images/model-manager/02-installed-models.png">
</picture>

Every model is grouped under **Standard** (Kokoro, Qwen3-TTS Base 0.6B/1.7B,
Qwen3-TTS VoiceDesign), **Optional add-ons** (Coqui XTTS v2), **Analyzer
models (Ollama)**, and **Speech recognition (ASR)**. Each row shows:

- **Disk size + path** — read straight off the model files on disk, not a
  cached estimate.
- **Status badges** — `Not installed`, `Weights missing` / `Needs repair`
  (present but broken — offers a **Repair** action instead of Load),
  `Installed`, or `Loaded`, plus `Default` / `Fallback` tags for the
  engines that hold those roles, and an integrity chip (`verified` /
  `mismatch` / `unpinned`) for fixed-file models.
- **Load / Stop** — the same [Model Control Pill](The-Model-Control-Pill)
  used everywhere else in the app, when the row has a usable install.
- **Install / Update / Repair** — expands an inline installer under the
  row for engines that ship one (Kokoro, Coqui, Qwen Base, Whisper). When
  Coqui will run on the processor (no graphics card it can use, or
  `COQUI_DEVICE=cpu`), its card says that it is slow, before and after install.
  See [Coqui XTTS v2](Voice-Engines#coqui-xtts-v2).
- **Remove** — deletes the model's weights from disk, gated by a confirm
  dialog that explains and blocks the three cases the server itself
  refuses: the model is currently loaded, it's the universal fallback
  engine, or it's your current default engine.

## Defaults for new books

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/model-manager/03-defaults-for-new-books-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/model-manager/03-defaults-for-new-books.png">
  <img alt="Defaults for new books" src="images/model-manager/03-defaults-for-new-books.png">
</picture>

| Knob | What it does | Default | Range |
|---|---|---|---|
| Analysis model | Model used to analyze new books | Automatic (`account.defaultAnalysisModel` is unset): `OLLAMA_MODEL` or `GEMINI_MODEL` for the saved engine, else the Advanced Settings model, else the shipped default; the picker shows which. Not offered for the OpenAI-compatible engine | Automatic ∪ curated list ∪ live Ollama tags |
| Voice engine | Default TTS engine for new books | `account.defaultTtsEngine` | Kokoro / Qwen3-TTS / Coqui |
| Voice model | Default voice model, scoped to chosen engine | resolved `defaultTtsModelKey` | engine-dependent |

## Two-model analyzer split (advanced)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/model-manager/04-analyzer-split-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/model-manager/04-analyzer-split.png">
  <img alt="Two-model analyzer split" src="images/model-manager/04-analyzer-split.png">
</picture>

Splits analysis across two models so cast detection and sentence
attribution run concurrently on different free-tier rate-limit buckets.
**Off by default** — both phases use your default analysis model until you
opt in.

| Knob | What it does | Default | Range |
|---|---|---|---|
| Phase 0 model (cast detection) | Model used for cast detection | blank = server default | dropdown |
| Phase 1 model (attribution) | Model used for sentence attribution | blank = server default | dropdown |
| Phase 1 minimum chapter lag | Chapters Phase 0 must clear before Phase 1 starts | 10 (effective) | integer, 0–50 |

## Voice engine

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/model-manager/05-voice-engine-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/model-manager/05-voice-engine.png">
  <img alt="Voice engine settings" src="images/model-manager/05-voice-engine.png">
</picture>

| Knob | What it does | Default | Range |
|---|---|---|---|
| Auto-start with server | Starts the TTS sidecar automatically with the server (needs server restart) | `true` | boolean |
| Keep both voice engines loaded | Dual-model mode — both engines resident at once | `false` | boolean |
| Generation workers | Chapters synthesized concurrently | 1 | integer, 1–4 |

## Server configuration

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/model-manager/06-server-config-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/model-manager/06-server-config.png">
  <img alt="Server configuration" src="images/model-manager/06-server-config.png">
</picture>

| Knob | What it does | Default | Range |
|---|---|---|---|
| Voice engine URL | Base URL of the TTS sidecar. Leave blank to use the voice engine bundled with the app | (blank; the field shows the automatic address) | string, private/loopback host only |
| Analyzer engine | Routes analysis through Gemini direct vs. local Ollama for THIS account | `local` | local / gemini |
| Ollama URL | Base URL of the local Ollama daemon | `http://localhost:11434` | string |
| Gemini API key | API key for Gemini analyzer calls and voice descriptions; optional for voice design | (unset) | string |

The Gemini API key field carries a **"Get a Gemini API key"** link to a
one-minute [step-by-step walkthrough](Getting-a-Gemini-API-Key), so you don't
have to hunt for where Google issues one.

A note under the field says who writes the short description behind each
designed voice. With a key saved, Gemini writes it by default, and the
character's name, profile and up to six of their lines are sent to Google, even
if your books are analysed by a local model. Without a key, your default
analysis model writes it. To pick a different writer, set **Persona generation
engine** in [Advanced Settings](Advanced-Settings).

> **Your analyzer engine choice is here in the Model Manager.** It's saved
> to your account and defaults to `local` (Ollama daemon) — or `gemini` to
> run analysis directly through the free Gemini API. When the engine is
> `gemini`, a Gemini API key is required; when it's `local`, the analyzer
> falls back to Gemini if the local daemon becomes unreachable and a Gemini API
> key is set, unless **Analyzer fallback** in Advanced settings is set to
> something else. This is the only control that decides your
> engine — any stray `ANALYZER` setting in `server/.env` is ignored.

## Install / update analyzer (Ollama)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/model-manager/07-install-ollama-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/model-manager/07-install-ollama.png">
  <img alt="Install / update analyzer" src="images/model-manager/07-install-ollama.png">
</picture>

Install the Ollama daemon and pull analyzer model weights — pull-tag UI plus
a live health probe. On Windows and macOS, click **Install Ollama**. On Linux
the app doesn't install it: copy the command that the card shows, run it in a
terminal on the computer that runs Castwright, then press **Check again**. The voice-engine / ASR
models (Kokoro, Qwen, Coqui, Whisper) install from their own rows in
**Installed models** above, not here.

This card also carries an at-a-glance **analyzer-readiness chip** — the same
server-resolved status the first-run wizard shows: green **"Analyzer ready"**
(the resolved analyzer will run *and* a second one is provisioned as backup),
amber **"ready — no backup"** (it'll run, but nothing is there to fall back
on), or red **"Analyzer needed"** (it won't run as configured). Amber is a
non-blocking signal, not an error — a cloud-only setup reads amber by design.

Next: [Advanced Settings](Advanced-Settings).
