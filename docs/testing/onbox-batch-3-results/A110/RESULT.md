# A110 · Model-tier-aware cold ASR admission seed (#3347, PR #3357): on-box result

- **Run date:** 2026-12-04, 11:31 to 11:51 local (UTC+11; 2026-12-04 00:31 to 00:51 UTC). Ticket #4941, parent #4926. Log times are local.
- **Lane:** `claude`.
- **Hardware used:** one RTX 4070 Laptop, 8188 MiB, driver 621.01, Windows (WDDM). No second card.
- **Versions:** commit `24b21266` on `chore/ops-onbox-batch-3`, server run from source (`npm run dev` entry point `scripts/dev-server.mjs`, from `server/`). `origin/main` was `55373938` and was **not** run; a search of the `main.py` difference for ASR, Whisper, transcribe, capacity and seed lines found none. faster-whisper 1.2.1, ctranslate2 4.8.0, torch 2.11.0+cu128, sidecar 1.15.0.
- **Model:** `large-v3` (`Systran/faster-whisper-large-v3`, `model.bin` 3,087,284,237 bytes, already in the HuggingFace cache; nothing was downloaded). `ASR_DEVICE=cuda`, `ASR_COMPUTE_TYPE` unset, so the sidecar used `int8_float16`.
- **GPU baseline:** `nvidia-smi` 0 MiB used / 7948 MiB free before the first start and after every stop. `steam.exe` was listed as a compute app with no memory figure. No Ollama model was loaded.
- **Ports:** server 8210, sidecar 9130.

## Setup actually used

- `ASR_MODEL=large-v3` and `ASR_DEVICE=cuda` appended to this worktree's `server/.env` for the run; the file was restored afterwards.
- `USER_SETTINGS_FILE` pointed at a scratch copy of the shared user settings with `qa.asr.model=large-v3` (the shared file overrides it with `small`), `qa.asr.device=cuda`, `qa.asr.enabled=false`, `sidecarUrl=http://localhost:9130`, `backupEnabled=false`, `allowCloudFallback=false`. The copy was deleted afterwards. Shell: `LAN_HTTPS=0`, `PRELOAD_KOKORO=0`. `SEG_CAPACITY_ADMISSION` unset (admission on).
- Requests went straight to the sidecar: `POST http://127.0.0.1:9130/transcribe`, headers `X-Sample-Rate: 16000`, `X-Language: en`, body 195,840 bytes (6.12 s int16 mono, one Coalfall sentence spoken by Windows SAPI). Driver: `probe.py.txt`.
- Squeeze: `ballast.py.txt`, a separate process using the sidecar venv's torch, filling the card until `nvidia-smi` showed the target free figure.
- Every run below started a fresh stack, with no Whisper resident (`asr_loaded=False`).
- `/health` has **no `denials_503` field**. In #3347 that name is a counter written by that run's own harness (`x_result.json`). The equivalent here is the 503 count in the probe output.
- No row-versus-brief disagreement was found.

## Owed bullets

### 1. "With `ASR_MODEL=large-v3` and `ASR_DEVICE=cuda`, trigger a cold `/transcribe` …": **FAIL** (cause already filed: #4995)

Two cold requests on a card squeezed by an outside process. **Both were granted: 200, no 503** (0 refusals in 2 cold requests). This is the silent grant the criterion rules out.

First squeeze (`squeeze1-events.txt`, `squeeze1-ballast.txt`):

```
11:33:35.523 squeezed, before: nvidia-smi used,free = 7206 MiB, 743 MiB | /capacity cuda:0 freeMb=7068 totalMb=8187 | /health asr_loaded=False asr_device=cuda free_mb=7411 ... inflight_synth=0
11:33:35.586 squeezed request 1: POST /transcribe ...
11:34:56.006 squeezed request 1: HTTP 200 in 80.42 s body={"text":"The commission arrived at Coalfall on a grey morning, sealed in wax the colour of old embers.", ...}
```

```
2026-12-04 11:33:39.008 [sidecar] Loading Whisper ASR model=large-v3 device=cuda:0 compute=int8_float16 revision=(unpinned) ...
2026-12-04 11:34:54.194 [sidecar] Whisper ASR loaded (model=large-v3 device=cuda:0).
```

The load took 75 s against 11 s on an idle card. Requests 2 and 3 in that file were warm (Whisper by then resident), so they are not counted. Free memory read 298 MiB after the load, below the brief's 500 MiB floor; the ballast was released straight after.

Second squeeze, fresh stack (`squeeze2-console.txt`, `squeeze2-events.txt`):

```
--- no ballast
separate process torch.cuda.mem_get_info: free_MiB=7068 total_MiB=8187
separate process NVML: free_MiB=7834 used_MiB=353
nvidia-smi used,free: 114 MiB, 7835 MiB
{"devices":[{"kind":"cuda","index":0,...,"totalMb":8187,"freeMb":7068},...]}
--- ballast
separate process torch.cuda.mem_get_info: free_MiB=7068 total_MiB=8187
separate process NVML: free_MiB=773 used_MiB=7414
nvidia-smi used,free: 7175 MiB, 774 MiB
{"devices":[{"kind":"cuda","index":0,...,"totalMb":8187,"freeMb":7068},...]}
11:48:29.405 squeezed, before: nvidia-smi used,free = 7062 MiB, 887 MiB | /capacity cuda:0 freeMb=7068 ... asr_loaded=False
11:48:43.261 squeezed request 1: HTTP 200 in 13.78 s
11:48:43.269 503 count = 0 of 1
```

(The `nvidia-smi` rows without ballast include the short-lived reading process's own CUDA context.) Free memory read 264 MiB after this load.

**Reading:** on this box the sidecar's free-VRAM figure (`torch.cuda.mem_get_info`) did not move when another process took about 6.9 GB. The admission therefore saw 7068 MiB free and correctly, by its own numbers, granted. This is the open bug **#4995**, so no second bug was filed; the ASR evidence was added there (https://github.com/dudarenok-maker/Castwright/issues/4995#issuecomment-7397245071).

**Unsqueezed control:** the same request on the same cold model with no ballast answered 200 (`peak1-events.txt`, `peak2-events.txt`). The squeezed runs did not differ from it in status.

**Supplementary: the gate does refuse when it can see the pressure** (`inprocess-pressure-events.txt`, `design.py.txt`). The pressure here was the sidecar's own Qwen voice design in flight, not an outside squeeze, and `nvidia-smi` free was 2718 MiB, **outside the 500-900 MB band**. So it does not discharge the bullet.

```
11:50:18.408 design in flight, before: nvidia-smi used,free = 5231 MiB, 2718 MiB | /capacity cuda:0 freeMb=1950 ... asr_loaded=False ... inflight_synth=1
11:50:18.512 request during design: HTTP 503 in 0.02 s body={"noCapacity":true,"neededMb":2560,"deviceKey":"cuda:0"}
11:50:18.513 design still in flight after response: True
```

```
INFO:     127.0.0.1:53618 - "POST /transcribe HTTP/1.1" 503 Service Unavailable
```

For the fold child: after #4995 is fixed, check its final design before re-running. Its brief v2 refuses on outside usage only for callers that send `X-Capacity-Foreign: refuse`, so a hand-sent `/transcribe` may need that header.

### 2. "With more headroom, measure the actual peak VRAM of a real `large-v3` cold load …": **PASS** (measured; within 15 % of the seed)

Card otherwise idle, fresh stack each time, `nvidia-smi --query-gpu=timestamp,memory.used,memory.free --format=csv -lms 100` from about 5 s before the cold request until after a second (warm) transcribe. Raw: `peak1-gpu.csv`, `peak2-gpu.csv`; summary `peak-summary.txt` (`peakstat.py.txt`).

| Run | Samples (rate) | Baseline | Peak | Peak − baseline | vs 2560 | Settled after |
|---|---|---|---|---|---|---|
| peak1 | 239 (9.2 Hz) | 0 MiB | 2371 MiB | **2371 MiB** | −189 (−7.4 %) | 2083 MiB |
| peak2 | 232 (9.3 Hz) | 0 MiB | 2339 MiB | **2339 MiB** | −221 (−8.6 %) | 2083 MiB |

```
11:44:55.044 cold request: POST /transcribe ... (6.12 s int16 mono)
11:45:08.562 cold request: HTTP 200 in 13.52 s
11:46:22.226 cold request: POST /transcribe ...
11:46:35.145 cold request: HTTP 200 in 12.92 s
```

The measured peak is below the seed by less than the brief's 15 % threshold, so no follow-up `type:chore` issue was filed. Limits of the number: it covers `int8_float16` only and a 6.12 s clip; longer audio, other compute types and `medium` were not measured. The baseline is `nvidia-smi` "used", which does not include the driver's reserved memory.

## Cleanup

- All six stacks were stopped with `taskkill /T /F` on the recorded launcher pid; after each, no recorded pid was alive and nothing listened on 8210 or 9130. One peak attempt hung in this run's own wrapper script before sending any request; it was stopped and its stack killed. Another failed to start (wrapper path error) and sent nothing.
- Both ballast processes exited.
- The supplementary design wrote three scratch voice files (`a110-4941-pressure.json`, `.pt`, `__master.wav`) in the worktree workspace's `voices/qwen/`; they were deleted. A before/after listing of the shared sidecar `voices/` folder showed no difference.
- `server/.env` restored, scratch settings copy deleted, `nvidia-smi` 0 MiB used.

**Row verdict: KEEP — still owed: bullet 1 (FAIL: a cold large-v3 /transcribe on a card squeezed by an outside process to 743 and 887 MiB free answered 200, because the sidecar's free-VRAM reading ignores other processes on this box, #4995)**
