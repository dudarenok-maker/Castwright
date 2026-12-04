# A105 · Qwen base17 eviction guard and _DEVICE_LEDGER serialization (#2752, PR #2790, #2809/#2810): on-box result

- **Run date:** 2026-12-04, 11:01 to 11:25 local (UTC+11; 2026-12-04 00:01 to 00:25 UTC). Ticket #4940, parent #4926. Log times below are local.
- **Lane:** `claude`.
- **Hardware used:** one RTX 4070 Laptop, 8188 MiB (torch total 8,585 MB), driver 621.01. No second card.
- **Versions:** commit `5c34982f` on `chore/ops-onbox-batch-3`, server run from source (`npm run dev` in `server/`). `origin/main` was `d79f73f0` and was **not** run; its sidecar `main.py` differs (25 insertions, 32 deletions), and a search of that diff for arbiter, design and Kokoro lines found none. App 1.15.0, Node v24.22.3, torch 2.11.0+cu128, qwen-tts 0.1.1, kokoro-onnx 0.5.0, onnxruntime-gpu 1.26.0.
- **Models:** Qwen3-TTS 1.7B VoiceDesign plus 0.6B Base (design), Kokoro v1.0 ONNX.
- **GPU baseline:** `nvidia-smi` 0 MiB before the start and 0 MiB after the stop. The only other compute-app entry was `steam.exe`. `ollama ps` empty at the end.
- **Ports:** server 8210, sidecar 9130.

## Setup actually used

- `server/.env` holds only `PORT`, `WORKSPACE_DIR`, `LOCAL_TTS_PORT` and `GEMINI_API_KEY`; no `*_DEVICE` pin. In the shell: `LAN_HTTPS=0`, `PRELOAD_KOKORO=1`, `USER_SETTINGS_FILE` on a scratch copy of the shared user settings (`sidecarUrl=http://localhost:9130`, `backupEnabled=false`, `allowCloudFallback=false`, `qa.asr.enabled=false`; deleted afterwards).
- **Where Kokoro runs:** on the GPU. `/health` reported `devices.kokoro: "cuda"`, `cuda_verified: true`; loading it moves `nvidia-smi` by about 520 MiB (5649 to 6167 MiB). The concern in #2631 that it stays on CPU did not apply.
- **Instruments:** `/health` polled about every 0.25 s plus the request time (`kokoro_loaded`, `qwen_design_resident`, `inflight_synth`); `nvidia-smi --query-gpu=memory.used -lms 250`; the sidecar's own log. Per-process GPU memory is `[N/A]` on this driver, so `nvidia-smi` cannot attribute memory to a model by itself. Driver script: `probe.py.txt` (one file, run once per scenario name; it was extended between runs to add the direct-call scenarios).
- **The arbiter logs no enter or release line.** `_VdKokoroArbiter` has no log call. The times below come from the lines the sidecar does write: `qwen voice design: ... load_ms design_fwd_ms distil_ms total_ms` (logged at the end of a design; start = log time minus `total_ms`; forward end = start + `load_ms` + `design_fwd_ms` + `distil_ms`), `Loading Kokoro model=` (first line a Kokoro synth writes once the arbiter admits it, because the design had unloaded Kokoro) and `kokoro synth:`. `Designed + cached` is written after the release and after the voice files are saved, so it is only an upper bound on the release.
- Designs wrote only scratch voices (server route with `preview: true`, or direct calls with `a105-4940-*` ids). The voice and sample files they created were deleted; the workspace file list matches the one taken before the run. `.telemetry/model-vram-stats.jsonl` was appended to by the app.

## Control (no design in flight)

`control-events.txt`: raw `POST :9130/synthesize` (`engine: kokoro`, `af_bella`, 93 chars), all HTTP 200, 249856 bytes. Warm: 4.72 s (first inference after load), 0.45 s, 0.44 s. Cold, after `/unload kokoro` (the state a design leaves it in): **3.14 s and 3.12 s**.

## Owed bullets

The row has one owed observation, written as two run bullets and a third bullet on how to time them.

### 1. "With Kokoro resident on the same card, start a design forward and fire a raw Kokoro `/synthesize` …": **STILL OWED** (owner decision on one clause)

Run `single`: server route `POST /api/books/castwright__coalfall-saga__the-coalfall-commission/cast/wren/design-voice` (`preview: true`, persona supplied), Kokoro resident at the start, raw Kokoro request fired about 1 s into the design forward.

```
11:04:09.499 Kokoro model unloaded.
11:04:09.503 Loading Qwen VoiceDesign model=Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign on cuda:0 (transient) …
11:04:38.221 Qwen Base loaded.
11:04:39.259 K kokoro POST /synthesize send                      (probe)
11:05:04.882 Loading Kokoro model=...kokoro-v1.0.onnx ...
11:05:07.022 Kokoro loaded.
11:05:07.047 Designed + cached Qwen voice 'qwen-staging-YFRZzywVVbvutXUXtzrRo'
11:05:07.742 kokoro synth: voice=af_bella text_len=93 gen_ms=721 audio_ms=5205 rtf=0.14
11:05:31.342 qwen voice design: voice=qwen-staging-YFRZzywVVbvutXUXtzrRo lang=English load_ms=28718 design_fwd_ms=26222 distil_ms=438 audition_ms=24294 total_ms=81839
```

- **Ordering clause ("the Kokoro synth starts only after the design forward has completed and the arbiter has cleared"): observed as required.** Design start = 11:05:31.342 − 81.839 s = 11:04:09.503; forward end = +28.718 +26.222 +0.438 = **11:05:04.881**. Kokoro's load began at **11:05:04.882**. The request waited 28.49 s end to end, against 3.1 s for the cold control.
- **Residency during the forward: never both.** 194 `/health` samples from 11:04:09.7 to 11:05:04.87: `kokoro_loaded` false in all of them, `qwen_design_resident` true while inflight. `nvidia-smi` stayed at 5581 to 5619 MiB from 11:04:38.3 to the release.
- **Residency after the release: both resident.** From 11:05:07 `/health` shows `kokoro_loaded: true` and `qwen_design_resident: true` together, and `nvidia-smi` reads 6167 to 6171 MiB, while design A was still in its audition synth. It stayed so after the design returned. In the next run VoiceDesign remained with Kokoro until the idle watchdog freed it: `11:07:16.515 Kokoro loaded.` to `11:09:51.297 Qwen VoiceDesign freed after >120s idle (watchdog).`

**Why this is not marked PASS or FAIL.** The bullet says to sample "across the forward" and then "Confirm the card never shows the Kokoro model and the VoiceDesign 1.7B resident at the same time". Read as scoped to the forward, it passed. Read literally (never), it is false: the arbiter covers only the forwards, VoiceDesign is kept resident for its 120 s idle TTL, and the queued Kokoro synth reloads Kokoro beside it the moment the arbiter clears. No out-of-memory or recycle was seen (free memory about 1.05 GB). **Owner decision needed:** is co-residency after the forward acceptable? If yes, reword the clause to "during a VoiceDesign forward" and this bullet is a PASS on the evidence above. If no, it is a defect to file. No bug was filed by this run.

Note on the eviction path: on the server route, the server itself unloads Kokoro first (`11:04:09.437 [generation] VRAM reconcile: evicting unused Qwen tier(s) [Kokoro]`, after two 503 admission refusals, `access-excerpt.txt`). The sidecar's own eviction line (`Evicting resident Kokoro to free VRAM for VoiceDesign load.`) was seen in the `overlap-admoff` run below.

### 2. "Repeat with two designs overlapping …": **PASS** (only reachable with `SEG_CAPACITY_ADMISSION=0`)

**The default configuration did not let two designs overlap on this 8 GB card.**

- Server route, two characters of one book (`double-samebook-serverroute-*`): the per-book design lock (`withDesignLock`, `server/src/tts/design-lock.ts`) held B until A had returned, so there was no overlap; B then drew 65 × `503` from the sidecar and returned after 248 s, once the idle watchdog had freed VoiceDesign. Not counted. (Kokoro was admitted at A's release, `11:07:14.501`, with B not holding the arbiter.)
- Direct sidecar calls, default admission (`overlapdefault-*`): B sent while A was forwarding answered in 0.02 s `503 {"noCapacity":true,"neededMb":745,"deviceKey":"cuda:0"}`.
- A direct design with only Kokoro resident was also refused (`direct-first-refused-events.txt`: `503 {"noCapacity":true,"neededMb":6144,...}`).

The counted run restarted the stack with **`SEG_CAPACITY_ADMISSION=0`** added (the documented opt-out; it removes the admission refusal in front of the route; the arbiter and the models are the same). Run `overlap-admoff`: two direct `POST :9130/qwen/design-voice` calls, B sent as soon as A's models were loaded, the raw Kokoro request 1.5 s later.

```
11:22:25.345 Evicting resident Kokoro to free VRAM for VoiceDesign load.
11:22:47.143 Qwen Base loaded.
11:22:47.159 B design POST sidecar /qwen/design-voice send        (probe)
11:22:48.672 K kokoro POST /synthesize send                       (probe; inflight_synth 3 at 11:22:48.737)
11:23:10.655 Designed + cached Qwen voice 'a105-4940-A-overlap-admoff'
11:23:46.491 Loading Kokoro model=...kokoro-v1.0.onnx ...
11:23:48.731 Designed + cached Qwen voice 'a105-4940-B-overlap-admoff'
11:23:51.639 kokoro synth: voice=af_bella text_len=93 gen_ms=2913 audio_ms=5205 rtf=0.56
11:24:15.306 qwen voice design: voice=a105-4940-A-overlap-admoff lang=English load_ms=21798 design_fwd_ms=23061 distil_ms=410 audition_ms=64650 total_ms=109961
11:24:50.047 qwen voice design: voice=a105-4940-B-overlap-admoff lang=English load_ms=0 design_fwd_ms=35584 distil_ms=293 audition_ms=61316 total_ms=122878
```

- **The spans interleave.** A started 11:22:25.345; its forward ran 11:22:47.143 to **11:23:10.614**. B started 11:24:50.047 − 122.878 s = 11:22:47.169 with `load_ms=0`, so it was inside the arbiter about 23 s before A's release. The forwards share `_synth_lock`, so B's 35.877 s of forward and distil could not begin before A's ended: B's release is no earlier than **11:23:46.491**.
- **Kokoro stayed blocked past the first release.** Nothing loaded at A's release (A's `Designed + cached` at 11:23:10.655 has no Kokoro line before it). Kokoro's load began at **11:23:46.491**, at B's earliest possible release and 36 s after A's. The request waited 62.97 s.
- **No co-residency across either forward:** 291 `/health` samples from 11:22:25.45 to 11:23:46.48, `kokoro_loaded` false in all. `nvidia-smi` 5571 to 5647 MiB between 11:22:47.2 and 11:23:46.48, then 6169 to 6193 MiB once Kokoro had loaded.
- **Contrast:** with only one design holding the arbiter (runs `single` and `double-samebook-serverroute`), Kokoro was admitted at that design's forward end; here it was not.
- After B's release Kokoro and VoiceDesign were resident together again, the same point as in bullet 1.

### 3. "Time the run from the sidecar's own arbiter enter and release log lines, or from `nvidia-smi` …": **PASS**

Both runs above are timed from the sidecar's log lines and `nvidia-smi`, never from HTTP completion. The register names arbiter enter and release lines; the sidecar writes none, so the release is derived as described under "Setup actually used".

## Observations outside the row (no issue filed)

- On this card a second voice design right after a first one, with VoiceDesign and a reloaded Kokoro still resident, was refused by admission until VoiceDesign idled out (the 65 × 503 above; B took 248 s). During the wait the server console shows `design slow (180s)` and no refusal message.
- The 2026-09-08 failure (#3086: a Kokoro synth completing while two designs were in flight) did not reproduce. It was judged there from HTTP completion times.

## Cleanup

Both stacks were stopped with `taskkill /T /F` on the recorded launcher pids (39068, 3008); no listener on 8210 or 9130, no surviving recorded pid, no process with this worktree or the scratch directory in its command line. `nvidia-smi` 0 MiB.

## Files

`probe.py.txt`, `*-events.txt`, `*-health-transitions.jsonl` (only samples where a flag changed; the counts above were taken over the full series), `*-gpu.csv`, `sidecar-excerpt.txt`, `server-excerpt.txt`, `access-excerpt.txt`.

**Row verdict: KEEP — still owed: bullet 1 (owner decision: the "card never shows Kokoro and VoiceDesign resident together" clause held across the forward but not after the arbiter cleared; the ordering clause was observed). Bullet 2 passed, with SEG_CAPACITY_ADMISSION=0.**
