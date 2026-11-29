---
status: active
shipped: null
owner: null
---

# Driver-wide free VRAM: recognise outside usage, unload what Castwright can, never fail on the rest

> Status: active (code merged with this plan; on-box acceptance owed, register row A137)
> Key files: `server/tts-sidecar/main.py` (`_DriverMemReader`, `probe_capacity`, `_foreign_shortfall`, `_resolve_admission`, `_foreign_policy`, `_no_capacity`), `server/src/gpu/capacity-retry.ts`, `server/src/gpu/endpoint-eviction.ts`, `server/src/tts/qwen-render-preflight.ts`, `server/src/routes/generation.ts`
> URL surface: none (no UI; behaviour shows in `GET /capacity`, `GET /api/gpu/queue` and `logs/server.log`)
> OpenAPI ops: `GET /api/gpu/queue` (`devices[].driverFreeMb`, optional), sidecar `GET /capacity`

Issue [#4995](https://github.com/dudarenok-maker/Castwright/issues/4995). Builds on [264](264-vram-aware-gpu-placement.md)'s admission and [284](284-openai-compatible-analyzer.md)'s endpoint unload lever.

## Benefit / Rationale

- **User:** on Windows, when another program's model (an Ollama or llama-server model, an LM Studio model) has filled the graphics card, Castwright now unloads the analyzer model it is able to unload before it loads a voice. Before, the voice loaded on top of the full card and ran slowly. Anything it cannot free (a game, a browser, another app) still loads as it did before, with one log line saying so.
- **Technical:** on the display-attached card this was measured on (RTX 4070 Laptop, card 0, Windows), the sidecar's free-memory reading (`torch.cuda.mem_get_info`) did not move when another process filled the card, so that program's allocations were invisible to admission and the unload levers in `withCapacityRetry` never ran for them. This is a measurement on one card, not a general WDDM law: an earlier on-box run on the eGPU (card 1, no display) saw the sidecar's admission notice another process's usage (see "Known limits"). NVML's reading is the driver-wide one; it is now reported beside torch's and used for one purpose only, and where the two readings agree the change does nothing.
- **Architectural:** placement and admission are unchanged. The driver-wide figure never decides which card an op lands on or whether it is admitted; it only lets a caller that asked for it be told "the card is full because of other processes", so Node can unload what it owns first. Outside usage alone can never produce a new refusal.

## The problem, measured

Same box (RTX 4070 Laptop 8 GB, WDDM, torch 2.11.0+cu128, sidecar venv), card 0 read from the sidecar's own Python on 2026-11-29:

| State | `torch.cuda.mem_get_info` free | NVML free / used | `nvidia-smi` free / used |
|---|---|---|---|
| card empty | 7068 MiB | 7721 / 466 MiB | 7722 / 227 MiB |
| llama-server (CUDA build) holding the card | **7068 MiB** (unchanged) | **43** / 8144 MiB | 44 / 7905 MiB |

So on this card torch's reading did not see the other process while NVML's did (measured on card 0 only; the eGPU, card 1, read differently on 2026-09-21, see "Known limits"). NVML's device UUID (`GPU-1831b67f-…`) matches `torch.cuda.get_device_properties(0).uuid` (`1831b67f-…`) once the `GPU-` prefix is dropped, so cards are matched by UUID, never by index. Cost, measured: `nvmlInit` 28 ms once, `nvmlDeviceGetMemoryInfo` median 2 µs / p99 31 µs, so an uncached read on the event loop is fine. The consequence was that a voice job was never denied while an analyzer endpoint held the card, so register rows A116 and A136 could not observe their trigger.

A second hazard shaped the design: a load on a card another program has filled succeeds today (the driver pages into shared memory; slow, but it works). Letting the truthful figure simply replace the old one would turn that slow success into a hard capacity failure for anything Castwright cannot unload.

## Architectural impact

- **Principle: placement and admission stay exactly as on `main`.** `freeMb` is unchanged (still torch's figure); a CUDA row in `GET /capacity` gains only `driverFreeMb: int | null` (MiB, NVML free for that card; `null` when unreadable, switched off, or for a non-CUDA row). ROCm / MPS / CPU rows are untouched and never reach NVML. Card choice, the hint check, the eviction ladder and the refusal's `deviceKey` do not read it.
- **New seams:**
  - `_DriverMemReader` (`main.py`, module singleton `_DRIVER_MEM`): lazy guarded `nvmlInit()` once per process, never shut down (the C library refcounts init/shutdown, so `_foreign_pid_holds_device`'s per-call init/shutdown pair only moves the count between 1 and 2); a `{normalised uuid: handle}` map (lowercase, `GPU-` stripped); values are never cached (a cached figure is stale right after an unload, which is when Node re-posts). `free_mib(uuid)` never raises: unknown uuid, `idx-N` fallback uuid or MIG gives `None`; a handle error gives `None` for that card and marks the map stale, rebuilt at most once per 30 s (also for empty/incomplete builds and unknown uuids). A missing `pynvml` latches "unavailable" for good with one log line; a failed `nvmlInit` logs once and is retried after the same 30 s throttle (one "available again" line on recovery). Warmed off the event loop in `_start_device_probe`.
  - The advisory refusal (`foreignOnly`), see below.
  - Two request headers `X-Capacity-Foreign` (`refuse` or `probe`) and `X-Capacity-Foreign-Allow`, and a `/health` key `capacity_foreign_probe: true` advertising `probe`.
  - The Node outside-usage phase in `withCapacityRetry` (with a check-only `probeOnly` mode) and the check-only Qwen render pre-flight.
- **`_foreign_pid_holds_device`** (the foreign-process check behind the ASR footprint measurement) now resolves its NVML handle through the same UUID match; it used to read NVML by torch index, which is the wrong card whenever the two enumerate differently.
- **Reversibility:** `SIDECAR_CAPACITY_DRIVER_FREE=0` (below) turns the whole mechanism off; nothing on disk changes.

### The advisory refusal

`PlacementController._resolve_admission` takes a `foreign = {refuse: bool, allow: frozenset[str]}` parameter (default: today's behaviour, byte for byte). Only when `refuse` or `allow` is set, and before anything is held or evicted, `_foreign_shortfall` finds the card K that today's logic would admit the op on **without running the eviction ladder** (the same preferred-first-then-all `best_fit` over the same credited per-process candidates, so hint, pin and resident-credit rules are the existing ones). It returns an outside-usage verdict only when all of these hold:

1. such a K exists (if the op is short on torch's figure too, the ladder is needed and today's path runs);
2. K's row has a driver figure (`driverFreeMb` is not null);
3. on that driver figure, with the same credit, reservation and per-card reserve rules, the op does **not** fit on K;
4. the outside share, `freeMb - driverFreeMb`, is at least the noise floor `_FOREIGN_NOISE_FLOOR_MB = 256` MiB. The two readings are taken at different instants while our own ops allocate; the floor is the whole test (K fitting on the per-process figure already implies the gap is at least the shortfall on the driver figure, so a separate shortfall clause could never bind).

With a verdict: if `refuse` is set and K is not in `allow`, the sidecar answers 503 `{noCapacity: true, neededMb, deviceKey: K, foreignOnly: true, foreignMb}` (`neededMb` = the op's peak minus any resident-weights credit, excluding the reserve cushion; `foreignMb` = `freeMb - driverFreeMb`, in MiB) having held nothing and evicted nothing. If K is in `allow`, it falls through to today's path and logs once per card per 60 s: `admission (<engine>): <K> is short by the driver's figure only; ~N MB is held by other processes — admitting on the per-process figure as before (may spill into shared memory and run slowly)`. Every other outcome is today's path. Every other noCapacity body now also carries `foreignOnly: false, foreignMb: 0` (added on the wire by `_no_capacity`, which `/synthesize` now uses too; the controller's own-short dict is unchanged).

### The two headers

`_foreign_policy(req)` (never raises, length-bounded) reads `X-Capacity-Foreign: refuse` or `probe` (exact, case-insensitive, at most 16 chars; `probe` is `refuse` plus a `probe: True` key that only the two Qwen `/load` branches read, see "The probe" below) and `X-Capacity-Foreign-Allow: cuda:0[,cuda:1]` (whole value at most 128 chars, first 8 entries, each `(cuda|rocm):[0-9]{1,2}`, others dropped). It is threaded into all 11 `reservation()` call sites (`/load` x4, `/qwen/design-voice`, `/qwen/clone-voice`, `/qwen/mint-variant`, `/xtts/clone-voice`, `/synthesize`, `/transcribe`, `/embed`). A request without the headers is admitted exactly as before.

### The Node outside-usage phase (`withCapacityRetry`)

`doPost(signal, headers?)`: `withCapacityRetry` alone adds `X-Capacity-Foreign: refuse` (plus `X-Capacity-Foreign-Allow` for cards in cool-down), so the CPU branches of `embed-client` / `transcribe-client`, which call `doFetch` directly, never send it. Callers only forward the headers they are handed (`tts/sidecar.ts`, `routes/sidecar-health.ts` `/load`, `tts/design-voice-core.ts`, `tts/derive-engine-artifact.ts` merged with `X-Device-Hint`, `embed-client.ts`, `transcribe-client.ts`). On a `foreignOnly: true` refusal for card K, while still opted in:

1. **Ollama lever**, only if all hold: no analysis, script-review or bulk voice-design job is running (`isAnyAnalyzerRunBusy() || isAnyDesignBusy()`, whole-job state, which stays busy between two chunk calls) and no analyzer call is in flight; Ollama reports a model holding VRAM; the box has a single CUDA device, or `analyzer.ollama.expectedDevice` (a bare index) names K as `cuda:N`; and evicting would help on the driver figure (`neededMb` plus a 512 MiB margin for the reserve cushion the refusal's `neededMb` excludes). Once per call.
2. **Endpoint lever** (`evictEndpointsOnDevice` with `outsideUsage`): only endpoints whose `gpu` is exactly K (`any` counts only on a single-CUDA-device box), only per-model POSTs for models on record (the model-less `{}` POST, which unloads everything on llama-swap, is never sent on this path), the same per-endpoint busy re-check before every POST, each POST's timeout capped to the time left in the phase; LM Studio's `instance_id` retry still applies.
3. If a lever unloaded something: wait for the card to show it (poll `GET /capacity` until `driverFreeMb` rises), at most 3 s, then re-post still opted in.
4. Otherwise, or when the budget is spent, or when the opted-in re-post is refused `foreignOnly` again with nothing new to unload: drop the header **for the rest of this call**, start a 30 s cool-down for K, log once per card per cool-down window `[gpu] <engine> on <K>: about N MB of this card is held outside Castwright and nothing more could be unloaded (<endpoint notes>); loading anyway, as before — it may run slowly.` (the parenthetical is omitted when there are no notes; notes name only endpoints this path considered), and re-post at once.

`probeOnly: true` (used by the Qwen pre-flight) sends `probe` instead of `refuse`; a 2xx ends the call, a lever that unloaded something re-posts the probe, and when the phase gives up the cool-down is set and the call resolves `null` instead of re-posting (nothing to "load anyway"). A non-advisory refusal in probe mode is returned as it came, with no lever and no wait. A single-flight follower whose leader was aborted mid-phase treats that as "not decided" and runs the phase itself. Bounds: the whole phase spends at most 25 s of lever time per call (`OUTSIDE_PHASE_BUDGET_MS`); an abort (Pause) is honoured at every await. It never calls `evictIdleTts` / `freeKokoroForRender`, never sleeps in the attempt loop and never counts against `maxAttempts`, so an own-short refusal follows today's path untouched. **Cool-down:** per card (module-level, capped at 8 entries), 30 s, sent by later calls as `X-Capacity-Foreign-Allow` so a per-sentence `/synthesize` does not pay the phase on every call while a game holds the card; it is cleared only when an opted-in post is admitted on that card, never because a lever reported success (a llama-swap 200 alone does not clear it). **Single-flight per card:** concurrent calls refused for the same K share one phase's outcome (one set of lever attempts, one log line). A lever failure that is not an abort (settings, served-models or notes lookup throwing) falls to step 4: loading as today is never failed by this phase.

### The Qwen render pre-flight

A default Qwen book render synthesises through `/synthesize-batch`, which has no capacity admission, and the readiness gate never `/load`s, so the Qwen model loads lazily inside a call that can never trigger the phase. `preflightQwenLoad` (`server/src/tts/qwen-render-preflight.ts`, called in `renderBody` of `routes/generation.ts` right after `ensureReadyOrPause`, per chapter, only when the render uses a Qwen tier and Qwen is available) is **check-only: it never loads a model, never evicts one of the sidecar's, never reserves, and never changes which card Qwen lands on.** It reads the sidecar's `GET /health`; only if that advertises `capacity_foreign_probe: true` (an older sidecar would do a REAL load on the probe header, so without the key the pre-flight does nothing) and the tier this render uses is neither loaded nor loading (and the sidecar is not draining, poisoned or missing the package), it posts `/load {engine: "qwen", model}` with `X-Capacity-Foreign: probe` through `withCapacityRetry({probeOnly: true})`. If the card is full because of other processes, the same outside-usage phase as above runs (only what Castwright's analyzer endpoints and an idle Ollama hold is unloaded, never its voice models); then the probe is re-posted, or, when nothing more can be unloaded, the cool-down is set, one line is logged and the pre-flight returns. In every case the Qwen model then loads lazily exactly as it always did. The tier is the single one needed, or the run default when both are. It is single-flight per model (`GEN_WORKERS` chapters starting together share one health read and one probe), bounded by its own 35 s ceiling (`PREFLIGHT_CEILING_MS`: health read at most 5 s, plus the phase's 25 s budget, plus a margin; a literal `Promise.race`), tied to no chapter's signal (each chapter races the shared flight against its own signal, so one chapter's abort rejects only that chapter), and costs one `GET /health` per chapter start when the tier is already loaded. **It can never fail a render:** every failure (no capability, no capacity, non-2xx, timeout, network, malformed health) is logged once at warn with the error class only and the render proceeds; only a genuine abort of the caller's own signal propagates.

### The probe

`X-Capacity-Foreign: probe` is honoured on the two Qwen `/load` branches only (0.6B and 1.7B). `PlacementController.foreign_probe` runs just the outside-usage classification a real `/load` of that tier would run first (the same `_admission_view` inputs as `_resolve_admission`: engine, tier, pin), under the admission lock so it never classifies in the middle of another admission's eviction ladder. It takes no reservation, runs no eviction ladder, reclaim or CPU fallback, loads nothing and does not touch the engine's sticky device preference. Answers: **503** `{noCapacity: true, neededMb, deviceKey, foreignOnly: true, foreignMb}` when the card is full of outside usage and not in `allow`; **200** `{"status": "probe", "wouldRefuse": false}` otherwise (room, card in `allow`, no driver figure, kill switch off, `SEG_CAPACITY_ADMISSION=0`, or an own-short card where the ladder would be needed: that is not an outside-usage refusal); **200** `{"status": "ready"}` when the model is already loaded. On every other route and on the Kokoro / Coqui `/load` branches `probe` reads exactly as `refuse` does, so an unexpected sender can never turn a real operation into a no-op. `/health` carries `capacity_foreign_probe: true`.

## Kill switch

`SIDECAR_CAPACITY_DRIVER_FREE` (env only, default on; `0`/`false`/`no`/`off` disable it, parsed with `_parse_bool`; restart the sidecar to apply). Off: no NVML read, every CUDA row carries `driverFreeMb: null`, so no advisory refusal can occur and behaviour is exactly the pre-change one. Deliberately **not** a registry knob (every registry knob renders in Advanced Configuration; the owner chose env-only), so it follows the `SEG_CAPACITY_ADMISSION` pattern: a hand-written `# SIDECAR_CAPACITY_DRIVER_FREE=1` line in `server/.env.example`, prose in the wiki's Advanced Settings section 9, and it reaches the sidecar because `buildSidecarEnv` starts from `process.env` (pinned in `server/src/tts/sidecar-env.test.ts`). The sidecar pytest root `conftest.py` forces it to `0` for the suite.

## Invariants to preserve

1. **`freeMb` stays torch's figure; the driver figure rides beside it.** A CUDA row is `{kind, index, label, totalMb, freeMb, driverFreeMb}`; the rows minus `driverFreeMb` are identical with the switch on and off. Pinned: `server/tts-sidecar/tests/test_driver_mem.py` (`test_probe_rows_minus_driver_key_identical_with_switch_on_and_off`) and the differential table in `test_foreign_admission.py` (eight device states x driver lower/higher/null x policy None / no header: same card, same outcome).
2. **Without the headers, admission is today's, byte for byte.** `test_foreign_admission.py` (differential table; route sites: no header, malformed or oversized header and an `allow`-only header admit with 200).
3. **The advisory refusal holds nothing and runs no ladder step**, and fires only when all four conditions above hold (no K / K allowed / no driver figure / below the 256 MiB floor / engine resident with credit covering it each fall through). `test_foreign_admission.py` (spies on hold and eviction, one test per condition, two-card disagreement, hint failing the tolerance check, pinned and resident engines restrict K, Kokoro stays on the GPU where it lands today).
4. **The hard-recycle free-floor guard never sees NVML**: `_sample_card`, `DeviceLedger`, `/devices`, `/health.gpus`, `_enumerate_cuda_devices`, `_check_per_card_ceilings` and `PlacementController._device_free_mb` stay on torch. `test_driver_mem.py` (`test_hard_recycle_guard_paths_never_reach_nvml`, with an NVML that raises on any access).
5. **The reader never raises and never caches a value**; init once, never shut down, one lock; failure behaviour as above. `test_driver_mem.py`.
6. **Only a 2xx-then-admitted opted-in post clears a cool-down**; one phase per card per window; at most 25 s of lever time and 3 s of wait per call; never `evictIdleTts` / `freeKokoroForRender`; never counts against `maxAttempts`; an own-short refusal is untouched. `server/src/gpu/capacity-retry-foreign.test.ts`, `capacity-retry-foreign-wiring.test.ts` (default-closure wiring), and the unedited `capacity-retry.test.ts`.
7. **No model-less `{}` POST and no `any` endpoint on a multi-card box, on this path; Ollama is not evicted while any analysis, script-review or design job is busy, or on a multi-card box without a matching expected-analyzer GPU.** `capacity-retry-foreign.test.ts`, `endpoint-eviction-foreign.test.ts` (including the LM Studio `instance_id` retry on the restricted path).
8. **Callers forward the headers; the CPU branches send none.** One test per caller: `server/src/tts/sidecar-capacity-wiring.test.ts`, `server/src/routes/sidecar-health.test.ts`, `design-voice-core.test.ts`, `derive-engine-artifact.test.ts`, `embed-client.test.ts`, `transcribe-client.test.ts`.
9. **The Qwen pre-flight is check-only and never fails or delays a render beyond its own 35 s bound.** It never loads, reserves or evicts the sidecar's models (the sidecar's `probe` branches take no reservation: `server/tts-sidecar/tests/test_foreign_probe.py`), and only runs against a sidecar that advertises `capacity_foreign_probe`. `server/src/tts/qwen-render-preflight.test.ts`, the seam tests in `server/src/routes/generation-fallback-gate.test.ts` (order after the readiness gate, non-Qwen and Qwen-unavailable skip, abort as a pause, no mock leak) and `qwen-render-preflight.hermetic.test.ts` (the server test setup stubs it, so no route test reaches a real sidecar).
10. **The wire shape is in the contract.** `openapi.yaml` (`GpuQueueDevice.driverFreeMb`, `ComputeDevice` in `src/lib/api-types.ts`) and the openapi parity test.

## Not changed on purpose

- **`_sample_card` / `DeviceLedger` / `/devices` / `/health.gpus` stay on torch's reading.** They feed the hard-recycle free-floor guard; feeding NVML into them would recycle a sidecar that holds nothing, over and over, whenever another program fills the card. `_sample_card`'s docstring now says so.
- **`/synthesize-batch` has no admission** and still has none (for Qwen renders the check-only pre-flight asks the outside-usage question before the lazy load; nothing else is covered). It does carry the opt-in header now (it goes through the same retry helper), which is inert there.
- **Unload shapes for LM Studio and other servers are #4993's** (the `instance_id` retry); this change reuses them and adds none.
- **An outside-only shortfall does not unload Castwright's own idle voice models**, and a busy analyzer endpoint is not waited for: the load goes ahead and may spill (owner decisions, 2026-11-29). "Loaded anyway, may be slow" is a log line only; no UI.

## Behaviour users will notice (Windows, NVIDIA)

1. An Ollama model on the voice card with analysis idle: was loaded on top of and slow; now the Ollama model is unloaded and the voice model fits (the next analysis reloads Ollama).
2. An endpoint with an Unload URL and a model on record: was never unloaded for a voice job; now one unload attempt per model, then the load (rows A116 / A136 become observable).
3. A busy endpoint, no Unload URL, nothing on record, a slow or hanging Unload URL, or any other program: admitted as before, plus one log line. A116's earlier expectations of a wait or a capacity failure in those cases no longer hold where the only shortfall is outside usage; the row was rewritten with this change.
4. `GET /capacity` (and `GET /api/gpu/queue` `devices[].driverFreeMb`) gain one field; `freeMb` reads as before. Nothing in the UI renders it.
5. Linux is believed unchanged (the reading is believed already driver-wide there; unverified). ROCm / MPS / CPU and a missing `pynvml`: exactly as before.

## Known limits and open items

- **The per-process behaviour of `mem_get_info` was measured on card 0 only** (the laptop's display-attached 4070). The 2026-09-21 A24 run (`docs/testing/onbox-mechanical-batch1-results/a24-capacity-device-scope-2026-09-21/`) filled the eGPU (card 1) from a separate process and the sidecar's admission did see it, so on a card without a display the reading may already be driver-wide there. The design is safe either way: where torch already sees the outside usage, `freeMb - driverFreeMb` is about 0 and nothing changes. Row A137's two-card step records which it is.
- **The WDDM empty-card offset is about 650 MiB** (NVML free versus `nvidia-smi`'s used on an empty card, table above), so outside usage registers from roughly 900 MiB of other programs' memory: below the 256 MiB floor plus that offset the sidecar reads the card as not shared. Not a defect; the floor exists for noise.
- **`analyzer.ollama.expectedDevice` is an `nvidia-smi` index, assumed equal to the sidecar's CUDA index.** The two enumerations can differ (`CUDA_VISIBLE_DEVICES`, `CUDA_DEVICE_ORDER`); on a multi-card box with a mismatch the Ollama lever may name the wrong card or never fire. Blank on a multi-card box means Ollama is never evicted for outside usage.
- **Busy design, analysis and script-review jobs block the Ollama lever** (whole-job state, not the in-flight call counter).
- **How long after an unload's HTTP answer the driver figure rises** (Ollama `keep_alive: 0`, llama-server router, LM Studio) is unmeasured; it sizes the 3 s wait. A miss costs one extra headerless re-post and the `loading anyway` line.
- **The Linux reading offset is unmeasured**; the noise floor makes the change safe without it.
- **NVML refcount behaviour is documented, not exercised:** the claim that `_foreign_pid_holds_device`'s init/shutdown pair cannot invalidate the reader's handles rests on NVML's documentation and the python wrapper's own counter; the first probe can also race the startup warm-up (it waits once on the lock for the DLL load). Both on-box items (row A137).
- **The Ollama lever cannot tell whether `evictOllama` freed anything** (it returns nothing), so it counts as unloaded; the 3 s wait and step 4 cover a miss.
- **A Qwen render with both tiers needed pre-flights only the run default tier.** The pre-flight is check-only, so it can neither load the wrong tier nor wait on Castwright's own voice models: an own-short card answers the probe `200 probe` and the render proceeds at once. If every waiting chapter aborts, the shared flight still runs out its own bounded 35 s (only a lever already in progress finishes).
- **A sidecar older than this change** does not advertise `capacity_foreign_probe`, so the pre-flight skips (a render loads lazily, as before) and the outside-usage unload does not happen for a Qwen book render there; the other loads (cast design, `/api/sidecar/load`) are unaffected by the key.
- **#4997:** `/synthesize` admission passes no engine pin (unlike `/load`), so its refusals can name a card the pinned engine will not load onto. Pre-existing, filed separately, not changed here.
- **Only the first load in a cool-down window logs on the server side; the sidecar's `short by the driver's figure only` line appears only on later calls inside the window** (the first re-post after the phase gives up carries no headers, so the sidecar is not told). Intended, but worth knowing when reading logs.

## Test plan

### Automated coverage

- Pytest `server/tts-sidecar/tests/test_driver_mem.py` (reader: UUID match, reversed NVML order, `CUDA_VISIBLE_DEVICES` subset, `idx-N`, never cached, init once, refcount survival, failure latches and retries, lost GPU, kill switch, rows identical with the switch on and off, ROCm/MPS/CPU never touch NVML, hard-recycle paths never reach NVML).
- Pytest `server/tts-sidecar/tests/test_foreign_admission.py` (classification: differential table, one test per condition, spies, two-card, hint, pin, resident credit, Kokoro, allow-log rate limit, `_foreign_policy` parsing, `_no_capacity` defaults, all 11 route sites, an end-to-end test through the real `probe_capacity` and a fake NVML), `test_asr_footprint_measurement.py` (foreign-process check by UUID), `test_capacity.py` (new keys).
- Vitest server: `capacity-retry-foreign.test.ts`, `capacity-retry-foreign-wiring.test.ts`, `endpoint-eviction-foreign.test.ts`, `qwen-render-preflight.test.ts`, the caller wiring tests listed under invariant 8, `generation-fallback-gate.test.ts`, `sidecar-env.test.ts` (the kill switch reaches the sidecar).
- Pytest `server/tts-sidecar/tests/test_foreign_probe.py` (the probe: advisory 503 with nothing happening, `200 probe` with room / allow-listed / no driver figure / admission off / own-short, `ready` when loaded, no side effects on any path, agreement with a real `refuse` load, `probe` on Kokoro / Coqui `/load` and `/synthesize` behaving as `refuse`, the `/health` key).
- Vitest server additionally: `qwen-render-preflight.hermetic.test.ts`, and in `capacity-retry-foreign.test.ts` the `probeOnly` and leader-abort cases.
- Untested by design: the real NVML library, real unload latency, real Windows WDDM behaviour.

### Manual acceptance walkthrough

On the 8 GB RTX 4070 Laptop (Windows, WDDM), a CUDA build of llama-server to fill the card, a local Ollama, the sidecar; the 2-card boot for the last step. Recorded as register row A137 (and the trigger halves of A116 and A136).

1. **Reading.** Empty card: `GET <sidecar>/capacity` has `freeMb` as before and `driverFreeMb` within about 100 MiB of `nvidia-smi` free. llama-server holding about 7.9 GB: `driverFreeMb` within about 100 MiB of `nvidia-smi` free, `freeMb` unchanged.
2. **Router llama-server as an endpoint (A136, first bullet).** Endpoint gpu `cuda:0`, Unload URL set, a short analysis, then `POST /api/sidecar/load {"engine":"coqui"}`: one `no longer holds <model> (HTTP 200)`, `nvidia-smi` used drops by about the model, `/v1/models` says `unloaded`, load 200.
3. **Mistyped Unload URL (A136, second bullet).** `unload request … returned 404` warning, then one `loading anyway, as before` line; load 200; the model is still `loaded`.
4. **Outside usage Castwright cannot free.** llama-server not registered: Coqui load 200 in about the old time, one server.log `held outside Castwright` line, no unload POST; a second load within 30 s adds the sidecar's `short by the driver's figure only` line and no server line.
5. **Ollama.** Model on the GPU, analysis idle: a Qwen load evicts it. An analysis running (also between two of its calls): no eviction, admitted as before.
6. **Qwen book render** with the endpoint's model on the card and Qwen not loaded: the unload happens before the first chapter synthesises and the Qwen model then loads lazily (the pre-flight itself loads nothing; Qwen's card is the one a lazy load picks today). With Qwen already loaded: no extra request beyond `GET /health`. With only Castwright's own voice models in the way (no outside usage): no unload, no wait.
7. **Kokoro or Coqui chapter render under outside usage:** stays on the GPU; count the log lines (at most one per 30 s on the server, one per 60 s in the sidecar); compare wall time against the kill switch off.
8. **Kill switch** `SIDECAR_CAPACITY_DRIVER_FREE=0`: `driverFreeMb: null`, no new log lines, step 2 behaves as before this change; time 50 `GET /capacity` calls on and off.
9. **Unload latency:** how long after each server's HTTP answer `driverFreeMb` rises (Ollama, llama-server router, LM Studio) against the 3 s wait.
10. **2-card box:** `/capacity` rows match `nvidia-smi --query-gpu=index,uuid,memory.free` by UUID with and without `CUDA_VISIBLE_DEVICES=1`; the Ollama lever respects `analyzer.ollama.expectedDevice`.

## Out of scope

- Using the driver figure for placement or admission, or for the hard-recycle guard (see "Not changed on purpose").
- Unload shapes for servers other than those #4980 and #4993 cover, and any new UI for "loaded anyway".
- Admission for `/synthesize-batch`, and the `/synthesize` engine pin (#4997).

## Ship notes

(Filled in when status flips to `stable`, after the on-box row A137 is run.)
