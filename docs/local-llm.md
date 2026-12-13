# Local LLM in the analyzer — how we use it, and how to grow it

> Audience: future-me, opening this in ~3 months wondering "can we move to an
> 8B and still keep everything resident?". Written 2026-05-15.

This is not a regression plan (those live in `docs/features/29-…` for the
analyzer surface and `…/14-…` for the TTS sidecar). This is the _why_ — the
shape of the VRAM budget, the role the LLM plays, and the tradeoffs we'd hit
moving up a model size.

## What the local LLM actually does

Two stages, both pure JSON-in / JSON-out, both schema-constrained:

- **Stage 1 — cast detection.** Once per book (`whole_book_stage1`), then a
  per-chapter pass (`per_chapter_stage1`) that refines the cast against the
  actual chapter prose. Output: a list of characters with names, aliases, and
  a short bio line each.
- **Stage 2 — sentence-level attribution.** Per chapter. Output: every
  sentence tagged with which character speaks it (or `narrator`). This is the
  load-bearing one — it runs N times per book and dominates wall-clock.

The dispatch lives in `server/src/analyzer/ollama.ts` (`OllamaAnalyzer`, a `TransportAnalyzer` over `server/src/analyzer/transports/ollama-transport.ts`).
Both stages share the same retry loop, the same Zod-derived JSON schema, and
the same streaming-NDJSON read path.

## Why Ollama, not the SDK or a sidecar

We deliberately did **not** fold the LLM into the Python sidecar that hosts
XTTS. Reasons:

1. Ollama already has the GGUF loader, weight cache, and `keep_alive` eviction
   built in. Re-implementing those in Python to share a process gives nothing
   back.
2. Crash isolation. An XTTS OOM doesn't take the analyzer down and vice
   versa; the Node server treats them as two independent HTTP upstreams with
   independent health probes.
3. We can swap the analyzer model just by changing a tag — the rest of the
   stack doesn't know or care which weights are loaded.

The Node ↔ Ollama interface is plain `POST /api/chat` with `stream: true`.
No SDK. Errors are classified into "daemon unreachable" (→ Gemini fallback)
vs. "daemon up but misbehaving" (→ hard-fail and surface the error). The
classifier is `classifyConnectError` in `server/src/analyzer/transports/ollama-transport.ts`
and the policy is documented at the top of the same file.

## The VRAM budget — the actual constraint

8 GB total on the dev box — the site's "sweet spot" tier (`HARDWARE_LINE` in
`src/lib/brand.ts`). The site's entry-point tier is 6 GB; with that much less
headroom the budget below scales down accordingly — expect the 9B/8B analyzer
options and Coqui to no longer co-reside with anything else, and more frequent
cross-engine eviction via `withGpuLoad`. Three things compete for the 8 GB case:

| Tenant                 | Resident size     | When it's loaded                    |
| ---------------------- | ----------------- | ----------------------------------- |
| Analyzer (qwen3.5:4b)  | ~3.0 GB           | During Stage 1 + Stage 2            |
| Analyzer (qwen3.5:9b)  | ~6.6 GB           | During Stage 1 + Stage 2            |
| Analyzer (llama3.1:8b) | ~5.0 GB           | During Stage 1 + Stage 2            |
| XTTS v2 (Coqui)        | ~3.5 GB w/ fp16   | During generation                   |
| KV cache (16K ctx)     | ~1.0–1.5 GB extra | Same window as the analyzer weights |

These numbers are at default Ollama Q4_K_M quant. They are not gospel — Ollama
shows the true resident size in `/api/ps`, which our health probe already
surfaces (`server/src/routes/ollama-health.ts:34`).

Two pipeline phases never run concurrently — analysis runs to completion
before generation starts. So the question is **not** "fit both at once" but
"fit each, and switch cleanly".

We mediate the switch in two places:

1. **`keepAliveFor()`** in `server/src/analyzer/ollama-settings.ts`. Each model's
   `keep_alive` (an integer number of seconds) is resolved per model —
   a user override set in the Model Manager, else a coded default
   (`DEFAULT_KEEP_ALIVE_SECONDS`, `300` for the four models Castwright ships
   suggestions for), else `0`. `300` holds a model across the Stage 1 →
   Stage 2 → next-chapter loop, avoiding a multi-second weight reload between
   every call; `0` (the fallback for an unconfigured custom tag) unloads it
   as soon as the call returns. See
   [docs/features/263-per-model-keepalive.md](features/263-per-model-keepalive.md).
2. **The in-app Load/Stop pill.** `ModelControlPill` on the Analysing screen
   calls `POST /api/ollama/load` (warm) or `/unload` (evict). Loading the
   analyzer auto-evicts XTTS first via `api.unloadSidecar()` (see
   `src/views/analysing.tsx:616`) and surfaces a banner so the user sees the
   swap happen.

The `/load` endpoint is subtle: it **must** warm with the same `num_ctx` the
analyzer uses on real calls (`resolveAnalyzerNumCtx()`, knob `analyzer.ollama.numCtx`, default 32768), because Ollama keys
the in-VRAM model on `(model, num_ctx)`. Warming with the default 2048 and
then running analysis at 32768 triggers a silent full reload mid-stream,
which used to surface as "Analysis stream ended without a result event" with
no other signal. The reasoning is at `server/src/routes/ollama-health.ts:161`.

Castwright sends a model whose native context (from Ollama's `/api/show`) is smaller than `analyzer.ollama.numCtx` its own window instead, and sizes stage-1 sections to fit it; a window too small for the analysis prompt still runs, with a warning. On such a short window the running character roster and the characters carried over from earlier books in the series share what room is left: this book's most frequent and most recent characters first, then series characters, trimmed to fit, with a warning saying how many of each were sent. On a small model, some characters may then not be linked to their earlier names.

### Keeping the analyzer warm + the analyzer↔TTS / two-model-split gotcha (plan 222)

The analyzer model is kept **resident** across the chapter loop (`keep_alive`,
seconds, configured per model in the Model Manager — default `300` for the
supported models) so it isn't unloaded+reloaded between sections — reloading a multi-GB model every
section is the "VRAM sawtooth" / mid-stream stall that hurts large (especially
Cyrillic) books. A resident analyzer can't co-reside with a TTS/voice-design load
on a small GPU, so the server **evicts the resident analyzer before any sidecar
TTS/voice-design load** (or returns a 409 if an analysis is mid-flight), then loads.
On a roomy card (the roomiest device's *measured free* VRAM, minus the reserve,
≥ a heavy TTS decode peak `HEAVY_TTS_DECODE_FLOOR_MB` in `gpu-load.ts`) nothing
is evicted — analyzer + TTS coexist. That measured-free-VRAM test replaced the
retired `GPU_SAFE_COEXIST_MB` total-card-size threshold in #1737. See
`server/src/gpu/` + plan 222.

**Two-model analysis split — troubleshooting.** If you set TWO *different local*
models for the two analysis phases (`ANALYZER_PHASE0_MODEL` + `ANALYZER_PHASE1_MODEL`),
they can't both stay resident on a small GPU — they'll **reload between phases**,
slowing the run (each phase pays a cold model load). On an 8 GB card this is
unavoidable. To avoid it: use the **same** local model for both phases, pair **one
local + one cloud** model (Gemini uses no VRAM), or run on a **larger card** (12/16 GB)
where both co-reside. A VRAM-aware in-app warning + per-model MB budgeting is tracked
but deferred (issue #845 / `fs-45`) until there's measured telemetry from real
12/16 GB hardware.

## The TTS sidecar side of the budget

The analyzer table above is half the VRAM picture. The sidecar hosts three
synth engines plus Whisper ASR, each with its own resident size, preload
default, and eviction behaviour. The engine map is `ENGINES` in
`server/tts-sidecar/main.py:3401` (`coqui` / `kokoro` / `qwen`); ASR and the
speaker-embedding model (`SPK`) are standalone singletons outside that map
(`main.py:3301`, `3398`).

| Engine                      | Resident size    | Preload default                              | Idle eviction                              |
| ---------------------------- | ---------------- | --------------------------------------------- | -------------------------------------------- |
| Coqui XTTS v2                 | ~3.5 GB (fp16)    | `PRELOAD_COQUI=false` — button-driven          | none; explicit `/unload` only                |
| Kokoro v1                     | ~1 GB             | `PRELOAD_KOKORO=false` (fs-60) — warms on demand; opt in to eager | on-demand; warms on first synth or `/load`   |
| Qwen 0.6B-Base                | ~1.2 GB           | `PRELOAD_QWEN=false` — button-driven           | none; explicit `/unload` only                |
| Qwen 1.7B-Base                | ~3.4 GB           | `PRELOAD_QWEN_BASE17=false`                    | `QWEN_BASE17_IDLE_TTL` (default 120s)         |
| Qwen 1.7B-VoiceDesign          | ~4–5 GB           | never preloaded; always transient              | `QWEN_DESIGN_IDLE_TTL` (default 120s), or freed immediately at the next real `/synthesize` |
| Whisper ASR                   | 0 on CPU / ~150–400 MB (tiny/base/small) or ~2560 MB\* (medium and larger, e.g. large-v3) on CUDA | `SEG_ASR_ENABLED=false`, `ASR_DEVICE=cpu` | `ASR_IDLE_TTL` (default 120s), CUDA mode only |

\* Unlike the other rows, the ~2560 MB figure is a conservative, UNMEASURED
admission *reservation* (`_ASR_LARGE_MODEL_SEED_MB`), not a measured resident
footprint — see register row A110 (discharged 2026-12-11, removed from the register),
whose criteria covered a real `large-v3` cold-load measurement. `medium`'s own peak is unmeasured too, and pass 1's
estimate put it at roughly half of 2560, so `medium` likely over-reserves by
~2x; that gap isn't covered by A110's criteria and isn't tracked elsewhere.

(Env-var defaults + comments: `server/src/config/registry.ts:462-682`; sidecar
watchdog wiring: `main.py:3416-3538`. Correction vs. an old note that had
floated around as `autoPreloadKokoro`: the real var is `PRELOAD_KOKORO`.)

**Peak-under-load footprints (capacity-aware admission).** The resident
sizes in the table above are steady-state; admission needs the true DECODE
PEAK, which is higher than the resident weight size. `FootprintTable` in
`main.py` seeds these peaks as COLD-START PRIORS — the anchors below are the
machine-parseable ground truth a parity test (`test_footprints.py`) checks
against `SEED_FOOTPRINTS_MB`. They're measured real per-op decode peaks
(0.6B ~1952 MB, 1.7B mint ~5654 MB) rounded up with margin, refined once the
sidecar has real usage: once an engine/tier has accumulated >= 5 per-op
observations (each one taken only from a cold op, where the engine had no
model resident when the op was admitted: that op's own increment, the CUDA
allocated peak during the op minus the memory already allocated on that card
when it started; warm ops record nothing, and other engines already on the
card are not counted, #4163; two residuals remain: an overlapping op on the
same card can truncate or inflate a sample through the shared peak counter,
and memory another op frees during the window can push a sample below the
op's own weights), the seed is superseded by the
windowed p95 of the last 64 observations, which tracks real usage up OR
down instead of ratcheting to a single worst-case spike forever.

The two rare, heavy 1.7B **design-family** ops carry their own keys —
`qwen.1.7b.mint` (the base+base co-load behind `/qwen/mint-variant`) and
`qwen.1.7b.design` (`/qwen/design-voice`'s VoiceDesign load) — so a sample
could never be diluted by the far-more-frequent plain 1.7B synth
(`qwen.1.7b`, ~3915 MB) and its under-sized reservation (#1738). Since #4163's
cold-only gate they in practice stay at the 6144 seed: both ops leave the
0.6B-Base resident, so every later design or mint is warm and records nothing,
and only an op that finds no Qwen model at all can add a sample (five are
needed to supersede the seed).
Both are measured on-box (8 GB 4070, per-op allocated peak): mint ~5654 MB
(base+base) and design ~5440 MB (VoiceDesign-1.7B + 0.6B-Base audition, #1742),
so the shared 6144 seed keeps a ~9-13% margin over both and admits on a bare
8 GB card before either window warms.

`asr` splits by residency (#2094) AND, on the cold path, by model tier
(#3347/#3352): a COLD `/transcribe` (no Whisper model loaded yet) books the
`asr` cold-load peak (400 MB — weights materialisation + first-call warmup —
for `tiny`/`base`/`small`-tagged `ASR_MODEL` values, bumped to 2560 MB for
any other configured model, e.g. `large-v3`); an ALREADY-RESIDENT one books
the separate `asr.warm` key instead, unconditionally on model — the
forward-only activation cost, not the weight load a resident model has
already paid. `asr.warm`'s 128 MB is a conservative, UNMEASURED cold-start
prior (no on-box observation exists yet for this specific incremental
figure) rather than a measured value like the design-family pair above; the
large-model cold bump (2560 MB) was measured against a real `large-v3` cold load
(peak 2,371 and 2,339 MiB on 2026-12-04, and a squeezed card refused it with a 503
naming 2560 MB on 2026-12-11), tracked as register row **A110** (#3347), which was
discharged on 2026-12-11 and removed from the register.

Unlike the other seeds on this page, `asr.warm` has no real path to being
*learned* from, and on-box acceptance (#3036, register row A25 discharged
2026-09-20) reached that as a CONCLUSIVE negative result, not an open question. The
peak-observation mechanism reads torch's own caching-allocator peak
(`torch.cuda.max_memory_allocated`), but faster-whisper's CTranslate2 backend
allocates entirely outside it, so a warm forward measured that way read ~0 MB
(silently dropped by the `<= 0` observation guard) and never accumulated real
samples. `reservation()` measures ASR specifically via a device-wide
free-memory DELTA instead (`PlacementController._device_free_mb`,
`torch.cuda.mem_get_info`, a per-process reading on the Windows card it was measured on (display-attached, card 0; an eGPU run saw other processes) — it sees
this sidecar's own CTranslate2 allocations, which is what the delta needs, but
not another program's), which DOES see CTranslate2's allocations. Four
guards keep that delta honest rather than optimistic: an after-reading must
be present at all; a reading is discarded outright when any other engine
holds a concurrent reservation on the same device (the ledger's own
contamination signal); a foreign, non-sidecar process seen at EITHER the
before- or the after-snapshot discards it too (the residual gap this
paragraph used to flag is closed — this guard restores exactly that
coverage); and a WARM reading above the `asr` cold seed is discarded as
implausible (a resident forward should never need more than a cold load
would). Even with all four guards in place and a provably uncontended card
(0 MiB used, no compute processes at precheck), real on-box runs
(`docs/testing/onbox-3036-results/step-2-device-delta.md`) recorded ZERO
accepted warm samples across 6 real `/transcribe` calls, while the cold
`asr` key recorded a sample in the same session — proving the guards and the
reading path are both alive. The reason is structural, not a guard gap:
CTranslate2 allocates its arena once at load and reuses it per forward, so
device-wide free VRAM never measurably moves across a warm forward. `asr.warm`
therefore CANNOT converge under any measurement technique available on this
box — an own-process NVML delta was also tried (#3265) and failed for an
unrelated reason (Windows' WDDM driver returns `usedGpuMemory=None` for our
own PID). `SEED_FOOTPRINTS_MB["asr.warm"]`'s 128 MB stays the authoritative
value, not a placeholder awaiting more observations, now protected by the
guard set above against a same-process sibling reservation (e.g. a Kokoro
`/load` or a Qwen `/design-voice`/`/mint`) that opens and closes entirely
inside the measurement window, which none of the four guards can see on its
own.

A resident GPU speaker model (SPK / ECAPA) books `spk.warm` (128 MB, unmeasured,
not learned: #4163's cold-only gate records nothing for a warm op) instead of the 200 MB cold `spk` seed (#4102).

A Qwen mint with the 1.7B-Base resident, and a design with VoiceDesign resident,
book their FULL cold peak (`qwen.1.7b.mint` / `qwen.1.7b.design`); the resident
weights are credited only in the request's own fit check (the #4079 shape), so a
second admission nested inside is refused the way it is on `main` (#4102). A
mint's credit also includes the resident 0.6B audition base (#4237), and so does
a design's (it is part of the design's peak; with VoiceDesign cold a resident
0.6B alone is still credited, as it is for a mint), so a warm design fits on an 8 GB card with at most about
1.2 GB in use on it besides the sidecar's own models (the CUDA context and
anything else). Above that, up to about 1.6 GB, it waits for the idle watchdog
(~120-150 s at the default `QWEN_DESIGN_IDLE_TTL`) where an unprotected design
would have reloaded VoiceDesign in seconds, and it fails with `noCapacity` if
that TTL is above about 258 s.

<!-- footprint:kokoro=1200 -->
<!-- footprint:qwen=3072 -->
<!-- footprint:qwen.1.7b=6144 -->
<!-- footprint:qwen.1.7b.mint=6144 -->
<!-- footprint:qwen.1.7b.design=6144 -->
<!-- footprint:coqui=3584 -->
<!-- footprint:asr=400 -->
<!-- footprint:asr.warm=128 -->
<!-- footprint:asr.large=2560 -->
<!-- footprint:spk=200 -->
<!-- footprint:spk.warm=128 -->

**Load/unload path.** `POST /api/sidecar/load` (Node proxy
`server/src/routes/sidecar-health.ts:325`, 90s budget) and `POST
/api/sidecar/unload` (same file, `:368`, 2s budget) front the sidecar's own
`/load` / `/unload` handlers (`main.py:4903` onward), which are idempotent
per-engine via a `_load_lock`. This is the same pair `ModelControlPill` calls
for Coqui/Qwen; Kokoro has no pill because it's never explicitly loaded or
unloaded — see the table above.

**Co-residency — what the sidecar actually enforces vs. what it doesn't:**

- **Qwen 1.7B-VoiceDesign ↔ 1.7B-Base are mutually exclusive.** Loading
  either evicts the other; symmetric (`main.py:2532-2543`,
  `test_qwen_design_base17_exclusion.py`).
- **VoiceDesign evicts resident Kokoro first** (`main.py:2518-2531`,
  `_VD_KOKORO.design()` arbiter) — Kokoro's "always resident" default above
  is the thing that gets bumped.
- **Qwen 0.6B-Base and 1.7B-VoiceDesign DO co-reside** during an active
  design session — `_ensure_base_loaded()` runs alongside
  `_ensure_design_loaded()` (`main.py:2546`).
- **Loading any TTS engine evicts the resident analyzer first**, unless the
  roomiest card's measured free VRAM clears the coexist floor above — this is
  the `withGpuLoad` path already covered (`server/src/gpu/gpu-load.ts`).
- **VoiceDesign vs. ASR is *not* a hard sidecar-side exclusion.** There's no
  eviction code linking the two the way there is for VoiceDesign↔Base17 or
  VoiceDesign↔Kokoro — they're independent singletons with their own idle-TTL
  watchdogs. Any serialization between them comes from the serialized GPU
  fallback (one heavy op at a time — see below) or, with
  `SEG_CAPACITY_ADMISSION` on, the sidecar's per-op VRAM reservation. If you've
  seen this written elsewhere as a guaranteed exclusion, treat it as "governed
  by admission/serialization," not as sidecar-enforced.

**How concurrent GPU ops are gated (post-#1737).** The old hand-weighted
`GpuSemaphore` (a token-budget FIFO in the deleted `server/src/gpu/semaphore.ts`,
fed by per-engine costs in the deleted `server/src/tts/engine-vram-cost.ts` and
tuned by `GPU_VRAM_BUDGET` / `GPU_CONCURRENCY`) is **gone** — retired in the
capacity-admission cutover (#1737). What replaced it:

- **Heavy TTS/voice-design loads** go through `withGpuLoad` (`gpu-load.ts`),
  which coexists-or-evicts the analyzer from *measured* free VRAM (above).
- **The analyzer's own concurrency** rides a plain `CountSemaphore`
  (`server/src/gpu/count-semaphore.ts`) — the extracted count core of the old
  semaphore, no VRAM weights.
- **Per-op VRAM reservation** rides `SEG_CAPACITY_ADMISSION` (**default ON** as
  of #1720; set `=0` to opt out): the sidecar reserves each op's measured
  `FootprintTable` peak against a card's real free memory, with multi-GPU device
  steering. Opted out (`=0`), heavy GPU work runs **one op at a time** (a
  serialized fallback), and the only surviving GPU *admission* knob is the
  per-device `GPU_RESERVE_MB` cushion (the weighted-budget/concurrency knobs are
  gone). The §9 group still carries the sidecar
  *lifecycle* knobs that outlived the cutover — idle-eviction TTLs and the
  RAM/VRAM recycle+restart thresholds. See §9 of the wiki's Advanced Settings
  and [docs/features/264](features/264-vram-aware-gpu-placement.md).

Per-engine device pins (which physical GPU each engine targets, for
multi-GPU boxes) are covered later in this doc under "Moving from
`CUDA_VISIBLE_DEVICES` to per-engine pins" — same `registry.ts` config
surface, `tts.{coqui,kokoro,qwen}.device`.

## Pinning the analyzer to 100% GPU

By default Ollama makes its own GPU-vs-CPU layer-split decision on every model
load, based on a headroom heuristic. The heuristic is twitchy on an 8 GB card
under real load. After moving to `llama3.1:8b` at `num_ctx 16384`, `ollama ps`
reported `8.0 GB, 8%/92% CPU/GPU` — Ollama had silently offloaded ~8% of
layers (~640 MB) to system RAM. That offload is the largest single drag on
stage-2 wall-clock at that model size, and the UI gives no signal it's
happening.

Two complementary levers pin the analyzer to GPU-only:

1. **Daemon env vars** — KV-cache quantisation. Set as Windows system env
   vars (not session env), then restart the Ollama service so the daemon
   picks them up:
   - `OLLAMA_FLASH_ATTENTION=1`
   - `OLLAMA_KV_CACHE_TYPE=q8_0`

   `q8_0` halves the KV cache footprint vs. the default `f16` — at
   `num_ctx 16384` for an 8B model, that's roughly 2.0 GB → 1.0 GB, well
   above the ~640 MB we needed to recover. Flash-attention is a
   prerequisite for the KV-quant code path on most Ollama builds, so set
   them together. Both can be undone by deleting the env vars and
   restarting Ollama; neither bakes anything into the model weights.

2. **`ANALYZER_NUM_GPU` in the request body** — see
   `server/src/analyzer/ollama-settings.ts` (the constant lives next to
   `ANALYZER_NUM_CTX`). We thread `num_gpu: 999` into both
   `/api/chat` (analyzer calls) and `/api/generate` (the in-app `/load`
   warm-up). 999 is the standard "all layers" idiom — Ollama clamps to the
   real layer count per model (32 for llama3.1:8b, 40 for qwen3.5:9b). We
   prefer this over a hard-coded `32` so the knob stays correct if the
   default model swaps to a tag with a different layer count.

   Without this hint, Ollama keeps making the auto-split decision and the
   recovered VRAM from `q8_0` just becomes more headroom for the heuristic
   to leave unused. With it, Ollama either loads every layer to GPU or
   returns a clean OOM at load time — exactly the failure mode we want
   (visible, actionable) instead of silent slowdown.

**Verification.** After setting the env vars + restarting Ollama, click Load
on the in-app analyzer pill, then in PowerShell:

```
ollama ps
```

Expect roughly:

```
NAME           SIZE      PROCESSOR    CONTEXT
llama3.1:8b    ~7.0 GB   100% GPU     16384
```

SIZE should drop ~1 GB (KV cache halved). PROCESSOR should read `100% GPU`,
not `X% CPU/Y% GPU`. If it still shows a split, the daemon didn't pick up
the env vars — most commonly because they were set in a user shell rather
than as system env vars, or because the Ollama service was restarted before
the env vars were saved. `Get-Item Env:OLLAMA_KV_CACHE_TYPE` in a fresh
PowerShell window after restart is the quickest sanity check.

**Declaring the analyzer's GPU (`analyzer.ollama.expectedDevice`, "Expected analyzer GPU").**
Castwright cannot pin an external Ollama daemon to a card, so this setting is a
declaration: the `nvidia-smi` index you pinned Ollama to (e.g. `0`), which Castwright
assumes is the same index the voice engine uses for CUDA. It does two things: a
detected split that contradicts it is called out in Advanced Configuration, and on a
box with more than one CUDA card it tells Castwright which card the analyzer lives
on. When a voice model cannot load because something *outside* Castwright is filling
that card, and no analysis, script review or voice-design job is running, Castwright
may then unload the idle Ollama model to make room. Left blank on a multi-GPU box,
Ollama is never unloaded for that purpose; on a single-card box the setting is not needed.

## Why qwen3.5:4b is the default

Three reasons, in order of weight:

1. **It fits resident with the KV cache and still leaves headroom.** 3 GB
   weights + ~1 GB KV cache at 16K context = ~4 GB, on an 8 GB card. The
   other 4 GB is enough breathing room for the OS, the browser, and CUDA's
   own working set. We can take a chapter spike (long chapter, big sentence
   list) without paging.
2. **Schema-constrained decoding makes the "smarter model" gain shrink.** We
   pass each Zod schema through Zod 4's native `z.toJSONSchema` (`StageRunner` in
   `server/src/analyzer/runner/stage-runner.ts`) and Ollama's sampler is constrained
   to only emit tokens that keep the output a valid prefix of a value
   matching that schema. The 4B can't go off the rails structurally; the
   remaining variance is semantic, which is where bigger models help — but
   _less_ than they would without constrained decoding.
3. **Retry policy already absorbs most failures.** Validation-retry handles
   schema near-misses (replay-and-correct at low temperature), and
   `invalid-json` failures get a temperature bump + assistant-turn drop on
   retry (`INVALID_JSON_RETRY_TEMPERATURE = 0.6`). What's left after both is
   genuine inability — i.e. the work the bigger model would actually do.

The known weak spot is character-attribution edge cases on dialogue-dense
chapters where the speaker isn't named near the line. That's the kind of
thing an 8B might genuinely fix. See `project_qwen_invalid_json_experiment`
in memory for the deferred root-cause measurement pass.

## Moving up to an 8B: the actual options

> Since plan 221 the analyzer pickers are **dynamic** — they show the union of
> the curated `MODEL_OPTIONS` below and whatever you've actually pulled into
> Ollama (live, via `/api/ollama/health`). So you can `ollama pull` any tag and
> select it without editing this list; the curated entries below are the
> suggestions + their VRAM notes. Since plan 263, `keepAliveFor` resolves
> `keep_alive` per model (seconds) from a Model Manager-configured override
> or a coded default — there is no hardcoded resident-set list to edit.
> Cross-engine eviction before a TTS load is plan 222's `withGpuLoad`.

The curated candidates in the model picker (`src/lib/models.ts`):

- **qwen3.5:9b** — ~6.6 GB resident. Strongest on edge cases in my testing.
  Leaves ~1 GB of headroom for KV cache at 16K context, which is tight. It
  ships with the same `300`s coded default as the other supported models
  (Model Manager → keep-alive field); on a tight 8 GB card, set it to `0`
  there so it doesn't squat between chapters — that trades a multi-second
  reload between Stage 1 / Stage 2 / next chapter for the freed headroom.
- **llama3.1:8b** — ~5.0 GB resident. Middle ground. Probably the sweet spot
  for "8B class, but with room for the KV cache and headroom".

If the goal is **"keep the analyzer resident across the loop, with a real
8B-class model"**, the lever is short:

1. **Pick llama3.1:8b** (or any 8B-class GGUF at Q4_K_M).
2. **Set the model's keep-alive (seconds) in the Model Manager** — `llama3.1:8b`
   already ships a coded default of `300`; a custom/renamed tag defaults to
   `0` until you set it there. That keeps the model in VRAM across the
   Stage 1 → Stage 2 → next-chapter loop the same way the 4B is held.
3. **Verify under load.** Run a chapter analysis with `nvidia-smi -l 1` open
   alongside. Resident should sit around 5–6.5 GB (weights + KV) and stay
   stable across chapter boundaries (no reload pulse). If you see the
   resident drop to zero and re-climb between chapters, the keep-alive isn't
   sticking — check the Ollama log for "model unloaded" lines.
4. **Re-check the auto-evict flow.** Click XTTS Load on the Generate screen
   after analysis finishes; analyzer should evict cleanly and XTTS should
   load. The existing test (`src/views/analysing.test.tsx:365`) covers the
   reverse direction; an 8B that won't evict on demand is the main risk.

### What would _not_ fit

- **qwen3.5:9b held resident across the loop.** 6.6 GB weights + ~1.5 GB KV
  at 16K = 8.1 GB. Over budget. Either drop to `num_ctx: 8192` (smaller KV,
  but we picked 16K specifically because chapters were brushing the limit at
  8K — see `ANALYZER_NUM_CTX` in `server/src/analyzer/ollama-settings.ts`) or
  accept the per-call reload tax.
- **Anything plus XTTS at the same time.** Not a new constraint — the
  pipeline is already sequential. Worth re-stating because every model size
  conversation eventually rediscovers it.

### Quantisation as a separate lever

We're using whatever Ollama defaults to per tag (Q4_K_M for most). The
budgets above are at that quant. Q5_K_M / Q6_K push the resident size up
~15–25% per step and _might_ recover some accuracy; Q3 quants shrink the
weights but hit quality more visibly than schema-constrained decoding can
mask. Worth a measurement pass if the 8B move happens, but it's a separate
investigation — don't fold it in.

## Things to measure before flipping the default

The 4B is the default because it's _predictable_, not because it's
necessarily the best quality/throughput trade. Before changing
`DEFAULT_MODEL` (which is sourced from `FRONTEND_ACCOUNT_DEFAULTS` at
`src/lib/account-defaults.ts`), measure:

1. **First-attempt validation rate** per model on Stage 2 across the
   canonical e2e manuscript (`server/src/__fixtures__/the-coalfall-commission.md`). A model
   that's "smarter" but burns a retry every chapter loses on wall-clock.
2. **Wall-clock per chapter** with a `300`s keep-alive active (Model Manager).
   The reload tax is what dominates if the model isn't held resident.
3. **Resident size under real chapter load.** Long-chapter KV-cache spikes
   are the thing that pushes a "fits in theory" model into OOM territory.
   `nvidia-smi` during a Stage-2 pass on the longest chapter is the truth.
4. **Character-attribution quality on dialogue-dense passages.** The
   subjective measure that motivates the move in the first place. Pick 3–5
   chapters where the 4B currently struggles and diff the cast.json /
   attribution output between models.

Out of scope here: replacing Ollama with vLLM / TGI / llama.cpp directly.
Ollama's `keep_alive` + GGUF cache is doing real work for us; the cost of
ripping it out exceeds anything we'd reasonably gain on a single-GPU dev box.

## Moving from CUDA_VISIBLE_DEVICES to per-engine pins

If you previously set `CUDA_DEVICE_ORDER=PCI_BUS_ID` + `CUDA_VISIBLE_DEVICES=1,0`
in `server/.env` as a multi-GPU stop-gap, the Advanced Configuration device
picker (Voice engine & device) now replaces it with per-engine pins that
survive a driver renumber. To cut over:

1. Set each engine's device (Qwen/Coqui/Kokoro) explicitly in Advanced
   Configuration to the card you want.
2. Remove the `CUDA_DEVICE_ORDER` and `CUDA_VISIBLE_DEVICES` lines from
   `server/.env`.
3. Restart the server (a raw env var needs a server restart, not just a
   sidecar restart — see the design spec's "Apply semantics").

The sidecar logs a WARNING at startup if `CUDA_VISIBLE_DEVICES` is still set,
since it silently overrides every per-engine pin.
