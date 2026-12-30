# Advanced Settings

**Advanced configuration** (`#/advanced`) is where every tunable model,
generation, and QA knob lives — reached from Admin's **Advanced
configuration →** card or [Model Manager](Model-Manager)'s own pointer of
the same name. Everything here persists on disk and survives server
restarts; the page itself warns you're tuning "at your own risk."

The knobs are grouped into a collapsible, side-nav-indexed accordion:
LLM sampling parameters, analyzer chunking & truncation, analyzer prompts &
skills, analyzer models & endpoints, voice engine & device, voice batching &
throughput, per-sentence QA gates, audio loudness targets, GPU arbitration &
memory, analyzer rate limits, LAN access & device tokens, and dialogue-structure
attribution — 116 knobs across 12 groups in total. High-risk groups (marked
with a small warning glyph) start collapsed; the rest start open.

- **Reset all** (top-right) and a per-section **Reset section** button
  (once that section has at least one overridden value) both revert to
  shipped defaults, no partial-reset trap.
- Prompt-shaped knobs (group 3, below) render as an **Edit** / **Revert to
  default** pair instead of a form control — editing forks the prompt to
  your own copy; a `Using your fork` vs. `Using shipped default` chip
  always shows which one is active.
- A **Restart sidecar** banner appears the moment a sidecar-scoped change is
  pending, and a plainer amber banner appears for changes that need a full
  app restart instead. If `CUDA_VISIBLE_DEVICES` / `CUDA_DEVICE_ORDER` is
  set in `server/.env`, a banner explains that env var overrides every
  per-engine device pin in group 5, with a link to switch to per-engine pins.

**There's no Save button — by design.** Every field autosaves; that's the
whole point of the page (that's also why there's a **Revert** button per
field and **Reset section**/**Reset all**, instead of a Cancel). A
checkbox, dropdown, or GPU picker saves the instant you pick a new value.
A **number or text field saves when you leave it** — tab to the next
field, click elsewhere, or click that field's own **Revert** — not on
every keystroke. That's deliberate: typing "32768" one digit at a time and
firing a save on every digit would be both wasteful and, on a slow
connection, could make the field visibly flicker back to the old value
mid-type. Clicking **Revert** (or a **Reset** button) on a field you're
still typing into discards whatever you'd typed rather than saving it
first — so if you change your mind partway through, walking away from the
keyboard/mouse and clicking Revert is the same as never having typed
anything.

Apply-tag legend used in every table below: **live** (takes effect
immediately), **restart · sidecar** (needs the TTS sidecar restarted),
**restart · app** (needs the whole app restarted), **rebuilds env** (rebuilds
the Python virtual environment — not instant). A **.env** pill instead of any
of these means the value is locked by an environment variable and the field
is disabled.


### Analyzer request controls

Above the numbered groups, a card of its own sets how hard each analyzer model thinks. It lists
every Ollama model and, when a Gemini key is set, every Gemini model, each with a **Reasoning**
level. Only the levels that model can take are offered:

- **Gemini:** the 3.x Flash family uses `minimal`, `low`, `medium` and `high` (3.5 and 3.6 Flash,
  3.5 and 3.1 Flash-Lite) or `low`, `medium` and `high` (3.7 and 3.8 Flash, 3.1 Pro). Gemma 4 is on
  or off. Gemini 2.5 and models Castwright does not know offer Model default only.
- **Ollama:** `off`, `on` and Model default, plus `low`, `medium` and `high` once that model's own
  **Test** accepted them. A level the Test refused stops a run before it starts.

Nothing changes until you pick a level: Ollama keeps thinking off and Gemini keeps its own default.
A failure's "How to fix" list can link straight to a model's row here, scrolled into view and
highlighted. This card adds no setting to the groups below, so their knob count is unchanged.

### Custom payload

Below the reasoning levels, the same card has two editors: **Ollama custom parameters** and
**Gemini custom parameters**. Both are always shown, Gemini's too before a key is set. Each takes a
JSON object that Castwright merges **last** into every request to that engine. Invalid JSON shows an
error under the field and blocks the save. (An OpenAI-compatible endpoint has its own **Custom
parameters** field on the endpoint; see
[OpenAI-Compatible Analyzer Endpoints](OpenAI-Compatible-Analyzer-Endpoints).)

- **Ollama:** `{"options": {"min_p": 0.05}}`. Top-level keys replace the request's; `options` merges
  key by key, and `null` removes a key (never `options` itself).
- **Gemini:** `{"config": {"topK": 40}}`. Only a `config` object is accepted, merged key by key,
  and only these keys inside it: `temperature`, `topP`, `topK`, `maxOutputTokens`,
  `presencePenalty`, `frequencyPenalty`, `seed` and `safetySettings` (an array of
  `{ "category", "threshold" }` strings). `httpOptions` and `stopSequences` are refused.
- **Protected keys** are refused on save, and the message names them. Ollama: `model`, `messages`,
  `stream`, `format`, `think`, `keep_alive`, `tools`, `options.num_ctx`, `options.num_gpu`,
  `options.main_gpu` and `options.stop`. Gemini: `model` and `contents` at the top level. Keys
  named `__proto__`, `constructor` or `prototype` are refused at any depth.
- A temperature in the payload sets the first attempt only; the retry after a failed validation
  uses Castwright's own.
- **The output cap.** `options.num_predict` (Ollama) or `config.maxOutputTokens` (Gemini) in the
  payload takes over the output cap. A note under the editor says so, the matching setting
  (**Ollama num_predict** or **Gemini max output tokens**) is not used for that engine, and the run
  label reads "max output set by custom params". Any payload adds "+ custom params" to the label.
- **In an overflow failure,** a payload that sets the cap is the setting to change: the failure
  says **Raise the custom parameter "<key>"**, or **Set a value for the custom parameter "<key>"**
  when the key's value is `null` or `-1`, and a **Read: Custom payload** entry opens this section.
- **Not a place for credentials.** Payloads are never logged and are not written to analyzer files, but they
  are stored in your settings. Keys belong in their own fields. A string value of 8 or more characters is hidden
  if an error from the request that carried it repeats it back.

This adds no setting to the numbered groups, so their knob count is unchanged.

## 1. LLM sampling parameters

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/advanced-settings/01-llm-sampling-parameters-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/advanced-settings/01-llm-sampling-parameters.png">
  <img alt="LLM sampling parameters" src="images/advanced-settings/01-llm-sampling-parameters.png">
</picture>

| Knob | What it does | Default | Range | Apply | Risk |
|---|---|---|---|---|---|
| Ollama temperature | Sampling temperature for the first analysis attempt | 0.2 | 0–2, step 0.1 | live | medium |
| Ollama retry temperature | Temp used on invalid-JSON retries | 0.6 | 0–2, step 0.1 | live | medium |
| Ollama num_predict | Output-token cap for Ollama; -1 = predict until context fills | -1 | integer, min -1 | live | medium |
| Ollama structured output | "schema" sends the stage's JSON schema as Ollama `format`; "json" asks only for syntactically valid JSON; "off" sends no format. Every reply is still validated and retried once. | schema | schema, json, off | live | medium |
| Gemini max output tokens | Per-request output-token cap for Gemini | 0 | 0–1048576 | live | medium |
| Gemini temperature | Sampling temperature for cloud Gemini/Gemma analysis | 0.2 | 0–2, step 0.1 | live | medium |
| Gemini structured output | "auto" sends short stage-2 replies on a gemini- model as "schema" and every other call as "json"; "schema" also sends the stage schema as responseJsonSchema (reduced to Gemini's supported keywords); "json" sets responseMimeType only; "off" sends neither. | auto | auto, schema, json, off | live | medium |
| Gemini max input tokens per request | Per-request INPUT-token cap for cloud analyzer passes; body chunks are sized to this | 12000 | 1000–1000000 | live | medium |
| Gemini thinking idle timeout (ms) | Silence allowed before a Gemini answer starts: the wait for the first chunk, and each gap between thought summaries. 0 = automatic: 2 min for thinking models, else the 45 s idle window | 0 | integer, 0–290000 | live | medium |
| Gemini request ceiling (ms) | Absolute time limit for one Gemini analysis request attempt | 1800000 | integer, 60000–14400000 | live | medium |
| Ollama num_ctx | Context-window size sent on every /api/chat call; feeds the local (context-family) chunk-budget formulas below, Gemini ignores it | 32768 | integer, min 0 | live | medium |
| Ollama num_gpu | GPU layers for Ollama (999 = all) | 999 | integer, min 0 | live | medium |
| Ollama analyzer concurrency (K) | Max analyzer /api/chat calls in flight at once; also set Ollama-side OLLAMA_NUM_PARALLEL >= K | 2 | integer, min 1 | live | high |
| Ollama warm timeout (ms) | How long to wait for a cold Ollama model to load into VRAM before reporting unreachable | 120000 | integer, min 1000 | live | low |
| Analyzer eval-rate telemetry | Record per-pass Ollama decode speed (tok/s) to a JSONL log shown in the Admin analyzer-throughput panel | `true` | boolean | live | low |
| GPU-split detection probe | Enable on-demand nvidia-smi probes to detect whether the analyzer's Ollama model is split across GPUs; cached for 60s. Turn off to skip the diagnostic overhead if not needed. | `true` | boolean | live | low |

## 2. Analyzer chunking & truncation guards

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/advanced-settings/02-analyzer-chunking-truncation-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/advanced-settings/02-analyzer-chunking-truncation.png">
  <img alt="Analyzer chunking & truncation guards" src="images/advanced-settings/02-analyzer-chunking-truncation.png">
</picture>

| Knob | What it does | Default | Range | Apply | Risk |
|---|---|---|---|---|---|
| Stage-2 chunk char budget | Max chars per stage-2 attribution chunk before pre-emptive split; ceiling for both families — local derives max(1000, min(fraction × num_ctx × ~2 chars/token, this)), Gemini derives min(this, token-cap-derived body) | 9000 | integer | live | medium |
| Stage-2 local input fraction | Fraction of local num_ctx reserved for stage-2 INPUT; lower for a verbose local model whose output overflows the window; local (context-family) engines only, Gemini ignores it. OpenAI-compatible endpoints use it too: Stage 2 chunks are at most this fraction × the endpoint's Context size × 2 chars/token, capped by the pass ceiling, and an endpoint's Max input tokens per request (or its TPM limit, whichever is smaller) lowers that further. Both endpoint fields are edited in Model Manager → Analyzer endpoints. | 0.3 | 0.1–0.9, step 0.05 | live | medium |
| Stage-1 chunk char budget | Max chars per stage-1 cast-detection chunk before split; local derives the effective budget from num_ctx, Gemini ignores it and sizes instead from the max-input-tokens-per-request knob | 24000 | integer | live | medium |
| Stage-1 local input fraction | Fraction of local num_ctx reserved for stage-1 INPUT; lower for a verbose local model that overflows the window; local (context-family) engines only, Gemini ignores it. OpenAI-compatible endpoints use it too: Stage 1 chunks are at most this fraction × the endpoint's Context size × 2 chars/token, capped by the pass ceiling, and an endpoint's Max input tokens per request (or its TPM limit, whichever is smaller) lowers that further. Both endpoint fields are edited in Model Manager → Analyzer endpoints. | 0.7 | 0.1–0.9, step 0.05 | live | medium |
| Gemini output-heavy chunk chars | Per-chunk INPUT char budget for the output-heavy Gemini passes (script review, emotion, instruct annotation); local (context-family) engines ignore it and use the stage-1 cast-detection budget instead | 32000 | integer, min 2000 | live | medium |
| Coverage min ratio | Attributed/source word-ratio floor → treated as truncated | 0.6 | 0–1, step 0.05 | live | medium |
| Coverage max ratio | Ratio ceiling → treated as a repeat-loop | 1.6 | 1–5, step 0.1 | live | medium |
| Ending tail words | Trailing source words required present for "ending found" | 8 | integer | live | medium |
| Min duplicated-sentence run | Smallest contiguous dup run flagged as repeat-loop | 4 | integer | live | medium |
| Coverage-guard retries | Re-runs when stage-2 coverage fails; 0 disables the guard | 2 | integer | live | medium |
| Stage-2 output shape | What the model returns when it attributes sentences. "full": every sentence with its text. "compact": speakers only, for sentences the server numbers; a reply that fails the checks is redone in full. "shadow": a measurement mode that also makes the compact call and a second full call, and keeps the first full call's result. "compact" and "shadow" apply to English, German, Spanish, French, Japanese, Chinese and Russian books analysed by a local model, English, German, Spanish and French books analysed by Gemini, and English books analysed by an OpenAI-compatible endpoint, with the dialogue-structure engine on and the attribution prompt unedited, to chapters without line breaks inside their paragraphs, or, in English only, whose broken lines can be joined first (PDFs and text files often have them) | compact | full, shadow, compact | live | medium |

## 3. Analyzer prompts & skills

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/advanced-settings/03-analyzer-prompts-skills-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/advanced-settings/03-analyzer-prompts-skills.png">
  <img alt="Analyzer prompts & skills" src="images/advanced-settings/03-analyzer-prompts-skills.png">
</picture>

**High risk, starts collapsed.** All 6 rows are prompt-shaped — an Edit /
Revert-to-default pair, not a form control. Editing forks the prompt to
your own on-disk copy; nothing here changes until you explicitly edit.

| Knob | What it does | Default (shipped file) |
|---|---|---|
| Cast detection prompt | Phase-0 cast-detection skill sent to the model | `skills/audiobook-character-detection-per-chapter.md` |
| Sentence attribution prompt | Phase-1 sentence-attribution skill | `skills/audiobook-sentence-attribution.md` |
| Emotion annotation prompt | Per-quote emotion-annotation skill | `skills/audiobook-emotion-annotation.md` |
| Script review prompt | Per-chapter script-review ops skill | `skills/audiobook-script-review.md` |
| Instruct-annotation prompt | Delivery-direction / vocalization-flag skill | `skills/audiobook-instruct-annotation.md` |
| Voice-style prompt | Voice-persona-generation skill (one call/cast member) | `skills/audiobook-voice-style.md` |

## 4. Analyzer models & endpoints

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/advanced-settings/04-analyzer-models-endpoints-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/advanced-settings/04-analyzer-models-endpoints.png">
  <img alt="Analyzer models & endpoints" src="images/advanced-settings/04-analyzer-models-endpoints.png">
</picture>

Setting up an OpenAI-compatible server, and how the analyzer fallback and chunk size work: [OpenAI-Compatible Analyzer Endpoints](OpenAI-Compatible-Analyzer-Endpoints).

> Your analyzer engine choice lives in **[Model Manager](Model-Manager)** and is saved per account.

| Knob | What it does | Default | Range | Apply | Risk |
|---|---|---|---|---|---|
| Ollama URL | Base URL of the local Ollama daemon | `http://localhost:11434` | string | live | medium |
| Ollama model | Model tag for the /api/chat fallback | `qwen3.5:4b` | string | live | medium |
| Gemini analyzer model | Model used directly, or as the fallback when Analyzer fallback is gemini | `gemini-3.5-flash-lite` | string | live | medium |
| Analyzer fallback | Where analysis goes, one hop, when Ollama or an OpenAI-compatible endpoint is unreachable: `off`, `local` (the Ollama model a local run uses, shown beside it), `gemini` (needs a Gemini API key) or an endpoint model. A local primary never falls back to `local`. A reply that breaks off or a proxy 502 is retried, never a fallback. Saving a missing endpoint or a keyless `gemini` is refused. An install that turned the old "Cloud fallback" switch off reads as `off` until this is set — see "Fallback" on [OpenAI-Compatible Analyzer Endpoints](OpenAI-Compatible-Analyzer-Endpoints) | `gemini` | off / local / gemini / endpoint model | live | medium |
| Voice-style model | Model used to design each cast member's voice persona | `gemini-3.1-flash-lite` | string | live | medium |
| Persona generation engine | Which model writes the short voice description behind each designed voice. `auto` ("Automatic") uses Gemini when a Gemini key is saved, otherwise your default analysis model. `gemini` always uses the Gemini API (Voice-style model). `local` uses Ollama (Persona local model). An OpenAI-compatible endpoint model uses that endpoint. If the chosen model fails, no other one is tried. Saving an endpoint model whose endpoint is not configured is refused. A `PERSONA_GEN_ENGINE=gemini` line in `server/.env` with no key counts as `auto`; `gemini` saved here does not. | `auto` | auto / local / gemini / endpoint model | live | medium |
| Persona local model | Ollama tag used when Ollama writes the voice descriptions (persona generation engine "local", or "auto" with a local default analysis model); blank inherits analyzer model | (blank) | string | live | low |
| Phase-0 model override | Drives cast detection with a distinct model | (blank) | string | live | medium |
| Phase-1 model override | Drives sentence attribution with a distinct model | (blank) | string | live | medium |
| Phase-1 minimum lag (chapters) | Min completed Phase-0 chapters before Phase-1 dispatch starts; 0 releases lag | 10 | integer, min 0 | live | medium |
| Analyzer keep-alive | How long Ollama holds the resident analyzer model warm | `5m` | string (Ollama keep_alive syntax) | live | medium |
| Expected analyzer GPU | Declares the GPU (nvidia-smi index, assumed to be the same number the voice engine uses for that card) you've pinned Ollama to via the OS-level steps: a detected split that contradicts it is called out by name in Advanced Configuration, and on a multi-GPU box it lets Castwright unload the idle Ollama model to make room for a voice model on that card when something outside Castwright is filling it (blank = never unloaded for that) | (blank) | string | live | low |

## 5. Voice engine & device

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/advanced-settings/05-voice-engine-device-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/advanced-settings/05-voice-engine-device.png">
  <img alt="Voice engine & device" src="images/advanced-settings/05-voice-engine-device.png">
</picture>

**High risk, starts collapsed.** The headline knob is **Accelerator
profile**: `auto` (default) detects your hardware and picks NVIDIA/CUDA,
AMD/ROCm-DirectML, Apple/Metal, or CPU; pinning overrides that detection.
Changing it rebuilds the Python virtual environment and restarts the
sidecar — not instant, but your books/cast/voices are untouched.

| Knob | What it does | Default | Range | Apply | Risk |
|---|---|---|---|---|---|
| Accelerator profile | Which GPU stack all voice engines install+run on | `auto` | auto / nvidia / amd / cpu | rebuilds env | high |
| Coqui device | Device for Coqui XTTS v2 | `auto` | device dropdown | restart · sidecar | high |
| Kokoro device | Device for Kokoro (onnxruntime) | `auto` | device dropdown | restart · sidecar | high |
| Qwen device | PyTorch device for Qwen3-TTS | `auto` | device dropdown | restart · sidecar | high |
| Qwen attention impl | sdpa (default) vs flash_attention_2 | `sdpa` | sdpa / flash_attention_2 | restart · sidecar | high |
| Qwen codec device | Moves the Code2Wav codec decode off CPU onto a GPU — an opt-in speed boost | `cpu` | device dropdown | restart · sidecar | high |
| Qwen codec chunk size | Codec decode chunk width; lower it if GPU codec decode runs a card out of memory | 300 | integer, min 1 | restart · sidecar | high |
| Qwen codec left-context size | Codec chunk overlap, for smoother chunk boundaries | 25 | integer, min 0 | restart · sidecar | high |
| Preload Coqui at startup | Eager-load Coqui at boot (~3GB VRAM) | `false` | boolean | restart · sidecar | high |
| Preload Kokoro at startup | Eager-load Kokoro at boot (~1GB VRAM); off by default, so Kokoro warms on demand | `false` | boolean | restart · sidecar | high |
| Preload Qwen at startup | Eager-load Qwen Base at boot (~1.2GB VRAM) | `false` | boolean | restart · sidecar | high |
| Preload Qwen 1.7B-Base at startup | Eager-load 1.7B-Base for anchored emotion variants (~3.4GB) | `false` | boolean | restart · sidecar | high |
| Qwen degeneracy guard | Catches near-silent Qwen renders and reloads/retries instead of shipping them — leave on unless isolating a false-positive | `true` | boolean | restart · sidecar | medium |
| Coqui degeneracy guard | Catches near-silent Coqui/XTTS renders and retries with a fresh sample instead of shipping them — leave on unless isolating a false-positive (#2026) | `true` | boolean | restart · sidecar | medium |
| Pin Coqui import order at startup | Eagerly imports Coqui's TTS.api at boot so a prior ECAPA speaker-embed can't leave Coqui unloadable until a restart (#1944) | `true` | boolean | restart · sidecar | medium |

**Qwen codec device** ships off by default, so it changes nothing on its
own — leave it on `cpu` and every book renders exactly as it does today.
Flipping it to `auto` (or pinning a card) hands the codec's decode step to
your GPU alongside the rest of Qwen, which can meaningfully speed up
batches — but it also raises Qwen's VRAM footprint, so it's worth trying
chunk size lower before you commit a tight card to it. If a batch starts
spilling into slower shared GPU memory or the sidecar reports a poisoned
CUDA state, see [Troubleshooting](Troubleshooting#gpu-out-of-memory-vram)
and dial it back to `cpu`.

**Qwen degeneracy guard** is on by default and best left there. It's a
safety net, not a tuning knob: it catches the rare case where the Qwen model
runs without error but emits near-silent audio under VRAM churn, reloads and
retries the line, and escalates to a voice-engine recycle rather than shipping
the bad render. Turning it off removes that protection — only do so to isolate
a suspected false-positive on unusual text, and switch it back on afterwards.
See [Troubleshooting](Troubleshooting#a-line-came-out-silent-or-nearly-empty-qwen-degeneracy-guard).

**Coqui degeneracy guard** is the same idea, on the XTTS path (#2026): it
catches a Coqui render that comes back implausibly short for a substantial
line and retries once with a fresh sample — XTTS's decoder has no fixed
seed, so a bad render is usually just an unlucky draw, not a broken model,
and a resample alone clears it. On by default; turn it off only to isolate a
suspected false-positive on unusual text, and switch it back on afterwards.
See [Troubleshooting](Troubleshooting#a-coqui-line-came-out-silent-or-nearly-empty-coqui-degeneracy-guard).

A read-only **Analyzer (Ollama) device** row appears in the "Analyzer models & endpoints"
group (section 4, above) when the local analyzer is active — Ollama's device isn't
app-pinnable, so it just reports what the daemon is currently doing.

## 6. Voice batching & throughput

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/advanced-settings/06-voice-batching-throughput-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/advanced-settings/06-voice-batching-throughput.png">
  <img alt="Voice batching & throughput" src="images/advanced-settings/06-voice-batching-throughput.png">
</picture>

| Knob | What it does | Default | Range | Apply | Risk |
|---|---|---|---|---|---|
| Qwen batch size | Hard width cap for sentences packed per Qwen forward; 1 disables batching | 32 (4 on a Mac) | integer, min 1 | live | medium |
| Qwen batch token budget | Variable-width packing budget; 0 = fixed-width only | 3600 | integer, min 0 | live | medium |
| Qwen 1.7B batch size | Hard width cap for the 1.7B Quality tier | 32 (4 on a Mac) | integer, min 1 | live | medium |
| Qwen 1.7B batch token budget | Packing budget for the 1.7B tier | 3600 | integer, min 0 | live | medium |
| Qwen batch length bucketing | Sort batchable groups by length before slicing | `true` | boolean | live | medium |
| Generation workers | Chapters synthesised concurrently by the generation queue | 1 | integer, 1–4 | restart · app | medium |

## 7. Per-sentence QA gates

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/advanced-settings/07-per-sentence-qa-gates-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/advanced-settings/07-per-sentence-qa-gates.png">
  <img alt="Per-sentence QA gates" src="images/advanced-settings/07-per-sentence-qa-gates.png">
</picture>

Group risk is **low** overall, but 5 knobs in this group are individually
**medium** risk (Voice-QA device, Content-QA device, Content-QA model,
Content-QA compute type, Auto-fix voice mismatches) —
the table's risk column shows each correctly.

| Knob | What it does | Default | Range | Apply | Risk |
|---|---|---|---|---|---|
| Signal QA max re-records | Re-record budget for a suspect sentence; 0 disables gate | 2 | integer | live | low |
| Silence RMS threshold | RMS at/below = dead/near-silent | 0.003 | 0–0.1, step 0.001 | live | low |
| Noise floor | Amplitude below which counted silent | 0.01 | 0–0.1, step 0.001 | live | low |
| Max internal silence (s) | Longest near-silent run → suspect | 1.5 | 0.1–10, step 0.1 | live | low |
| Duration min ratio | Duration/expected ratio below = truncated | 0.4 | 0–5, step 0.1 | live | low |
| Duration max ratio | Ratio above = runaway/garbled | 2.5 | 0–5, step 0.1 | live | low |
| Runaway absolute floor (s) | Min audio length before "runaway" can fire; 0 disables | 3.0 | 0–30, step 0.5 | live | low |
| ASR QA enabled | Enable Whisper-based content verification | `false` | boolean | live | low |
| ASR max re-records | Re-record budget for ASR drift; 0 = flag only | 2 | integer | live | low |
| ASR sample rate | Transcribe 1-in-N sentences | 1 | integer | live | low |
| ASR max WER | Word-error-rate threshold for drift | 0.4 | 0–1, step 0.05 | live | low |
| ASR max WER (Spanish) | Spanish-specific WER cap | 0.45 | 0–1, step 0.05 | live | low |
| ASR max WER (Russian) | Russian-specific WER cap | 0.45 | 0–1, step 0.05 | live | low |
| ASR max WER (French) | French-specific WER cap | 0.45 | 0–1, step 0.05 | live | low |
| ASR max WER (German) | German-specific WER cap | 0.45 | 0–1, step 0.05 | live | low |
| Render-integrity QA (voice match) | ECAPA speaker-embed match check per rendered line | `false` | boolean | live | low |
| Voice-QA device | cpu (0 VRAM) vs cuda for the ECAPA embed | `cpu` | string | restart · sidecar | **medium** |
| Content-QA (Whisper) device | cpu vs cuda for Whisper | `cpu` | string | restart · sidecar | **medium** |
| Content-QA (Whisper) model | faster-whisper model size/name; cap at `base` on an 8 GB card. The name is not checked at save or at sidecar start; a name that cannot be loaded is reported under the top bar and as a warning on this row in Advanced Configuration after the first use (within about 30 s), and the chapter still renders without the check | `base` | string | restart · sidecar | **medium** |
| Content-QA (Whisper) compute type | CTranslate2 compute type; `sidecar-default` leaves it to the sidecar's own device-dependent fallback — `auto` is CT2's own distinct value | `sidecar-default` | enum | restart · sidecar | **medium** |
| Auto-fix voice mismatches | Re-render+replace severe voice mismatches | `false` | boolean | live | **medium** |
| ASR max deletion run | Longest deletion run → truncation/drop drift | 4 | integer | live | low |
| ASR min chars | Sentences shorter than this aren't scored | 12 | integer | live | low |
| ASR min reference words | 2-word single-sub mismatches routed to inconclusive; 0 disables | 2 | 0–10 | live | low |
| ASR max compound-bridge run | Token-run length rejoined to one manuscript token | 3 | 2–4 | live | low |
| ASR 1-word homophone tolerance | 1-word single-edit substitution treated as spelling variant | `true` | boolean | live | low |
| ASR max compression ratio | Whisper compression_ratio above = loop/hallucination | 2.4 | 1–10, step 0.1 | live | low |
| ASR min avg log-prob | Below this, transcript untrustworthy | -1.0 | -5–0, step 0.1 | live | low |
| ASR max no-speech prob | Above this, transcript untrustworthy | 0.6 | 0–1, step 0.05 | live | low |
| ASR catastrophic WER override | An untrustworthy transcript's WER at/above this (always ≥ max WER) + a real-collapse shape check → drift instead of inconclusive | 0.85 | 0–2, step 0.05 | live | low |

## 8. Audio loudness targets

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/advanced-settings/08-audio-loudness-targets-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/advanced-settings/08-audio-loudness-targets.png">
  <img alt="Audio loudness targets" src="images/advanced-settings/08-audio-loudness-targets.png">
</picture>

| Knob | What it does | Default | Range | Apply | Risk |
|---|---|---|---|---|---|
| Loudnorm enabled | Enable EBU R128 two-pass loudness normalization | `true` | boolean | live | low |
| Target LUFS | Integrated loudness target (-16 = Audible/ACX spec) | -16 | number | live | low |
| Loudness range (LRA) | Target loudness range in LU (11 = audiobook standard) | 11 | number | live | low |
| True-peak ceiling (dBTP) | True-peak ceiling; leaves codec headroom | -1.5 | number | live | low |

## 9. GPU arbitration, memory & lifecycle

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/advanced-settings/09-gpu-arbitration-memory-lifecycle-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/advanced-settings/09-gpu-arbitration-memory-lifecycle.png">
  <img alt="GPU arbitration, memory & lifecycle" src="images/advanced-settings/09-gpu-arbitration-memory-lifecycle.png">
</picture>

**High risk, starts collapsed.** One knob in this group is individually
**medium** risk (Per-card VRAM free floor) — everything else is high.

| Knob | What it does | Default | Range | Apply | Risk |
|---|---|---|---|---|---|
| Qwen VoiceDesign idle TTL (s) | Idle secs before freeing transient VoiceDesign model (~4-5GB) | 120 | integer, min 0 | restart · sidecar | high |
| Qwen 1.7B-Base idle TTL (s) | Idle secs before freeing resident 1.7B-Base (~3.4GB) | 120 | integer, min 0 | restart · sidecar | high |
| ASR (Whisper) idle TTL (s) | Idle secs before freeing Whisper model | 120 | integer, min 0 | restart · sidecar | high |
| Speaker-embed (ECAPA) idle TTL (s) | Idle secs before freeing ECAPA model | 120 | integer, min 0 | restart · sidecar | high |
| Coqui (XTTS) idle TTL (s) | Idle secs before a VRAM-starved op may reclaim resident XTTS (~3GB); no watchdog | 30 | integer, min 0 | restart · sidecar | high |
| Disable torch MKLDNN | Curb variable-shape CPU host-RAM leak; no-op on CUDA | `false` | boolean | restart · sidecar | high |
| Soft recycle threshold (MB committed RAM) | Clean recycle trigger (between batches or chapters); 0 disables | 0 | integer, min 0 | restart · sidecar | high |
| Hard restart threshold (MB committed RAM) | Sidecar self-exits at this RAM; 0 = auto (70% of total, at least 32 GB), -1 = off ([how to change it](#changing-the-voice-engines-ram-limit)) | 0 | integer, min -1 | restart · sidecar | high |
| Soft VRAM recycle threshold (MB reserved) | Recycle trigger; 0 = auto (90% of device VRAM), -1 = off | 0 | integer, min -1 | restart · sidecar | high |
| Hard VRAM restart threshold (MB reserved) | Self-exits to reset CUDA context; 0 = auto (98% of VRAM), -1 = off (the per-card check stays on) | 0 | integer, min -1 | restart · sidecar | high |
| Per-card VRAM free floor (MB) | Absolute free-VRAM floor before recycle | 1024 | integer, min 0 | restart · sidecar | **medium** |
| GPU VRAM reserve cap (MB) | Ceiling on the per-device safety cushion held back from every capacity-aware GPU admission (actual cushion = min(5% of that device's own VRAM, this cap)) | 500 | integer, min 0 | restart · sidecar | high |

**Capacity-aware GPU placement** (`SEG_CAPACITY_ADMISSION`, **on by default**;
set it to `0` to opt out) is the admission path for every heavy GPU op —
synthesis, engine loads, voice design, ASR transcription, speaker embedding —
that reserves each op's
own **measured VRAM footprint** against a card's actual free memory before
letting it start, rather than capping GPU work at a fixed global concurrency
limit. On a multi-GPU box it
steers each op to whichever card has the most free headroom, so moving
between a single 8 GB card and an 8+16 GB two-card setup needs no settings
change. Each engine/tier's footprint starts from a seeded cold-start estimate
and, once a handful of real ops have run, switches to a **self-correcting
estimate** — the 95th percentile of its last 64 real observations — so an
early conservative guess relaxes to match actual usage instead of staying
pinned to a single worst-case spike forever. The **GPU VRAM reserve cap
(MB)** knob above is a ceiling, not the reserve itself: the cushion actually
held back on any one card is 5% of *that card's* VRAM, capped at this value —
sized to the device rather than a flat subtraction that over-provisions a
small card and under-provisions a large one. On the Windows card this was
measured on (a laptop GPU that also drives the display), torch's free-memory
reading did not see VRAM another program (an Ollama or llama-server model, a
game, a browser) held on the card; on other cards it may already. So on an
NVIDIA card the sidecar also reports the driver's own (NVML) reading
(`driverFreeMb`) beside it; placement and admission still use torch's figure,
and the driver figure is used only to notice that the card is full because of
other programs (where the two readings agree, nothing changes). When a
voice-model load finds that, Castwright first unloads what it is able to
unload — the idle Ollama analyzer model (never while an analysis, script
review or voice-design job is running) and the Unload URL of analyzer
endpoints on that card; it never unloads its own voice models for it — waits up
to 3 seconds for the memory to show, then loads. Before a Qwen book render
starts, Castwright asks the same question with a check-only request that loads
and unloads none of the voice engine's models; if the card is full of other
programs it frees the same things, and the Qwen model then loads when the
render first needs it, as it always did. If nothing could be freed it loads
anyway, as before, and logs one line; it then pauses these attempts for that
card for 30 seconds (also after an attempt that did free the card, where the
pause stays 30 seconds every time). When an attempt frees nothing, the next such
pause within 10 minutes doubles (at most 10 minutes), so a slow Unload URL is not
re-tried for every sentence of a render; one successful unload resets it. Castwright counts the box as
single-card when the voice engine sees one NVIDIA card, so with
`CUDA_VISIBLE_DEVICES` hiding a card, pin your endpoints to a card and set
*Expected analyzer GPU*.
`SIDECAR_CAPACITY_DRIVER_FREE` (env only, **on by default**) set to `0` turns
the driver reading, and with it all of this, off — restart the sidecar to
apply. Setting `SEG_CAPACITY_ADMISSION`
to `0` opts out and makes this path dormant: heavy GPU work then runs one op at
a time (a simple serialized fallback — the earlier weighted-VRAM-budget and
per-engine-cost knobs it replaced have been retired), and only the lifecycle
knobs in the rest of this group still apply — the idle-eviction TTLs and the
RAM/VRAM recycle-and-restart thresholds. See
[Troubleshooting](Troubleshooting#gpu-capacity--vram-placement) if an op
won't place on a card it should fit, or the eGPU drops off the bus.

### Changing the voice engine's RAM limit

The voice engine restarts itself when its memory use (committed RAM) reaches
this limit. Automatic is 70% of your computer's RAM, and at least 32 GB. On a
computer with 32 GB of RAM or less, that is not below the RAM it has: to restart
earlier, set a lower value. To go higher, or to remove the limit:

1. Open **Admin**, then **Advanced configuration**, and open the group **GPU
   arbitration, memory & lifecycle**.
2. Type a value in **Hard restart threshold (MB committed RAM)**. It is in MB
   and replaces the automatic limit: `48000` is about 48 GB. `-1` means no
   limit. `0` goes back to automatic.
3. Click **Restart sidecar** in the banner that appears. If Castwright has
   stopped restarting the voice engine, quit Castwright and start it again
   instead.

**If the field is greyed out and marked `.env`**, a `SIDECAR_RESTART_MB` line in
`server/.env` is set. It wins over Settings.

- To change the limit there, edit that line (`SIDECAR_RESTART_MB=48000`), save,
  then quit Castwright and start it again.
- To use the field instead, delete the line or put `#` in front of it, then quit
  Castwright and start it again. If the line is `SIDECAR_RESTART_MB=0` (older
  installs often have it), the **Clean up** button in the notice about leftover
  defaults on the same page does this for you. It comments out every line that
  only repeats a default. The field unlocks after you quit Castwright and start
  it again; restarting only the voice engine is not enough.

With a limit that is too high, or none, memory can run out: the computer can
slow to a crawl, or the voice engine can crash.

This limit is for the computer's RAM. **Hard VRAM restart threshold**
(`SIDECAR_VRAM_RESTART_MB`) is a different limit, for the graphics card.

## 10. Analyzer rate limits

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/advanced-settings/10-gemini-rate-limits-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/advanced-settings/10-gemini-rate-limits.png">
  <img alt="Analyzer rate limits" src="images/advanced-settings/10-gemini-rate-limits.png">
</picture>

Per-model request, token and daily caps for Gemini models and OpenAI-compatible endpoint models, edited in the per-model table in this section. GEMINI_{RPM,TPM,RPD}_<slug> environment variables still win for Gemini models. Saved gemma overrides from earlier versions are migrated into the table.

## 11. LAN access & device tokens

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/advanced-settings/11-lan-access-device-tokens-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/advanced-settings/11-lan-access-device-tokens.png">
  <img alt="LAN access & device tokens" src="images/advanced-settings/11-lan-access-device-tokens.png">
</picture>

| Knob | What it does | Default | Range | Apply | Risk |
|---|---|---|---|---|---|
| Device authorization lifetime (days) | How long a newly authorized browser or device stays valid — changing this does not extend authorizations that already exist | 365 | integer, min 1, max 400 | live | low |

## 12. Dialogue-structure attribution

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/advanced-settings/12-dialogue-structure-attribution-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/advanced-settings/12-dialogue-structure-attribution.png">
  <img alt="Dialogue-structure attribution" src="images/advanced-settings/12-dialogue-structure-attribution.png">
</picture>

| Knob | What it does | Default | Range | Apply | Risk |
|---|---|---|---|---|---|
| Structure engine | Deterministic dialogue-structure pass that checks attributions against speech tags and derives honest confidence. Off = pre-engine behaviour. | `true` | boolean | live | medium |
| Attribution escalation | Second-pass re-query of unresolved dialogue windows: 'local' (default) uses the configured analyzer, 'cloud' the Gemini-API Gemma model, 'off' disables. | `local` | off / local / cloud | live | medium |
| Escalation windows per chapter | Cap on re-queried conversation windows per chapter. | 120 | integer, min 0 | live | low |
| Escalation windows per book | Cap on re-queried conversation windows per full-book analysis. | 600 | integer, min 0 | live | low |

Next: [Account & Settings](Account-and-Settings).
