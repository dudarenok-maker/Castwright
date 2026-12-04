# A4: audition engine and tier fidelity, capacity refusal with Coqui resident

- **Run date:** 2026-11-29, about 17:23 to 18:06 box local time (UTC+11; sidecar and server log stamps are local)
- **Lane:** `claude` (#4934, parent #4926)
- **Commit under test:** `dbdc74ed` on `chore/ops-onbox-batch-3`, app 1.15.0. Only results files sit on top of `main` @ `1567fb10`. `origin/main` @ `d5b80b29`, as fetched at the start of the run, has the same blocker list and refusal message (the one later edit in `capacity-retry.ts` is a comment).
- **Hardware used:** this box, one RTX 4070 Laptop 8 GB (driver 621.01, Windows/WDDM). No eGPU, no analyzer model loaded.
- **Versions:** node v24.22.3; torch 2.11.0+cu128; coqui-tts 0.27.5 (XTTS v2, fp16); qwen-tts 0.1.1 (`Qwen3-TTS-12Hz-0.6B-Base`; the test voice was designed with `1.7B-VoiceDesign`); headless Chromium through the worktree's `playwright`
- **Bugs filed:** [#5000](https://github.com/dudarenok-maker/Castwright/issues/5000)

## Setup actually used

- **Stack.** `node scripts/dev-server.mjs` (port 8210) and `vite` (port 5303), `BROWSER=none`; the server spawned this worktree's sidecar on port 9130 (`start-stack.ps1.txt`, `pids.txt`). Scratch `USER_SETTINGS_FILE` (`user-settings.json.txt`): preloads off, `autoStartSidecar: true`, TTS key `qwen3-tts-0.6b`.
- **Sidecar links.** `server/tts-sidecar/.venv` and `voices` were junctioned to the primary checkout (targets verified with `.Target`) and the two links removed at the end. They were absent when the run started.
- **Test voice.** A Qwen voice designed into this worktree's workspace through `POST /api/voice-library/design` (`design-response.json.txt`, 201 after 178 s), deleted at the end (`{"deleted":true}`).
- **Load.** `POST /api/sidecar/load {"engine":"coqui"}` returned `{"status":"ready"}`; residency read from `/health` (`model_loaded`) and `nvidia-smi` (1997 MiB for the sidecar with only Coqui).
- **Ballast.** `ballast.py.txt`: a second process holding a fixed CUDA tensor, 5200 MiB (run A) or 4900 to 5100 MiB (runs B, B2, C). Sizing probes are in `probe-readings.txt`.
- **Keep-alive (B, B2, C).** `keepalive.ps1.txt`: repeated Coqui auditions, like a sibling Coqui render, so Coqui is not idle.

### Where this differs from the brief

- Coqui weights are not under `server/tts-sidecar/voices/coqui` on this box (no such folder). They are in `%LOCALAPPDATA%\tts\tts_models--multilingual--multi-dataset--xtts_v2`; `/health` reported `coqui_weights_present: true`.
- A ballast in another process does not lower the sidecar's free-VRAM reading while the sidecar holds nothing (`free_mb` stayed 7348 with 5000 MiB held), and lowers it only in part once a model is loaded. That is the open bug [#4995](https://github.com/dudarenok-maker/Castwright/issues/4995). Refusals were still produced, with the ballast sized from measurement.
- The free-VRAM floor of about 600 MiB was set at ballast start but not held throughout: run B reached 470 MiB and one sample in run C reached 455 MiB, both after Coqui synths had run on top of the ballast. Runs A and B2 stayed at 618 MiB or above.

## Owed bullets

### 1. "Force a capacity failure with Coqui resident. …" : **FAIL**

The refusal was produced three times with Coqui resident. Each time the message was the generic one. It names neither Coqui nor the Stop button, and `blockers` is empty.

| Run | Refused op | Coqui during the request | Result |
|---|---|---|---|
| A | Coqui base-voice audition | `coqui_loaded=True` on 12 of 12 sampler lines | 503 after 60.7 s |
| B2 | Qwen designed-voice audition (API) | `coqui_loaded=True` on 16 of 16 sampler lines, keep-alives all 200 | 503 after 58.2 s |
| C | Same voice, **My voices → Preview** in the UI | `coqui_loaded=True` on 18 of 18 sampler lines | 503, shown on the card |

**Run A** (`run-A.txt`, `samplerA.txt`). Ballast 5200 MiB: `nvidia-smi used,free=7331 MiB, 618 MiB`, sidecar `free_mb=3610` (5436 without ballast). `POST /api/voices/raw-coqui-a4/sample`:

```
17:47:08.563 [A pressure] status=503 secs=60.7
response body: {"code":"no_capacity","message":"Not enough GPU memory for coqui (3584MB) — free VRAM or attach a second GPU.","blockers":[]}
```

**Run B2** (`run-B2.txt`, `samplerB2.txt`, `keepaliveB2.txt`). Ballast 4900 MiB: `7311 MiB, 638 MiB` just before the request. Sidecar footprints: Coqui learned 1901 MB, Qwen seed 3072 MB. `POST /api/voices/a4-audition/sample` (the audition route from #1849):

```
17:55:45.979 [B2 pressure] status=503 secs=58.2
response body: {"code":"no_capacity","message":"Not enough GPU memory for qwen (3072MB) — free VRAM or attach a second GPU.","blockers":[]}
17:55:47.445 [B2 right after pressure request] coqui_loaded=True qwen_loaded=False …
```

**Run C** (`run-C.txt`, screenshot `ui-qwen-refusal-coqui-loaded.png`). Ballast 4900 MiB. The row under the top bar read `Voice engines loaded: Coqui XTTS ready / Stop Coqui XTTS` before the click and when the error appeared. The card showed:

```
⚠ Voice library sample failed (503): {"error":"Not enough GPU memory for qwen (3072MB) — free VRAM or attach a second GPU."}
```

Server log (`server-err-excerpt.txt`): `18:01:28.443 [voice-library] sample failed NoCapacityError: Not enough GPU memory for qwen (3072MB) — free VRAM or attach a second GPU.`

The Stop button exists on screen; the error does not point to it.

**Controls** (ballast released, Coqui still resident, so the pressure caused each refusal):

| For | Request | Result |
|---|---|---|
| A | same Coqui audition | `status=200 secs=7.8`, `"cached":false` |
| B2 | same Qwen audition | `status=200 secs=53.7`, `"cached":false`; after it `coqui_loaded=True qwen_loaded=True` |
| C | same library sample route, called directly (`run-C-control.txt`) | `status=200 secs=103.6`, `"cached":false`; after it `coqui_loaded=True` |

**Why the message is generic (read from the code, not changed).** `describeVramBlockers` has no Coqui entry. `5a1520d7` ("stop naming Coqui as a VRAM blocker admission now evicts", #1894) removed it on purpose, after #1849, and `describe-vram-blockers.test.ts` pins that. The register row still asks for the name and the Stop location, so the bullet is FAIL against the row's criterion. Whether the fix is in the code or in the row is an owner decision, recorded in #5000.

## Other observations (not owed bullets)

- **Idle Coqui is evicted instead (run B, `run-B.txt`, `sidecar-excerpt.txt`).** My first Qwen attempt did not keep Coqui in use: the keep-alive synth was itself being refused (the Coqui footprint had 3 samples, below the 5 that replace the 3584 MB seed). The Qwen audition then returned 200 after 65.1 s:

  ```
  17:50:42.496 [sidecar] Coqui model freed (idle).
  17:50:42.497 [sidecar] admission ladder (qwen): evicted step coqui on cuda:0
  ```

  That run is not counted for the bullet. Its "control" line is a cache hit and proves nothing.
- **A Coqui load failed in run B, seen once, no issue filed.** The waiting keep-alive was admitted as the Qwen load started, so Coqui reloaded while Qwen Base was loading, and the Coqui synth answered 500 after `NotImplementedError: Cannot copy out of meta tensor; no data!` (traceback at the end of `sidecar-excerpt.txt`). The next Coqui request loaded and synthesised normally. #1469 and #1557 (closed) are the same error text on VoiceDesign loads. That overlapping loads caused it is an inference from the timestamps.
- The library card prints the raw JSON body inside its error text (noted in #5000).

## GPU hygiene and cleanup

- At 17:23 and again at 17:36 another job's sidecar `pytest` run held the card (up to 5600 MB). This run waited both times, unloading its own Coqui model the second time. No process this run did not start was stopped. Other short `pytest` runs were present during parts of runs B and C (`pytest_procs=2` in the sampler files).
- Both models unloaded, then the server and Vite process trees stopped by recorded pid (`pids.txt`); `recorded pids still alive: 0`, no listener on 8210, 9130 or 5303, `ollama ps` empty.
- Final `nvidia-smi`: 0 MiB used, 7948 MiB free (baseline at the start of GPU work: 0 MiB used).
- Left behind, all git-ignored: this run's cached sample MP3s under `server/audio/voices/` in the worktree, and its lines in `logs/`.

**Row verdict: KEEP — still owed: bullet 1 (capacity failure with Coqui resident), FAIL: the error neither names Coqui nor says where its Stop button is (#5000)**
