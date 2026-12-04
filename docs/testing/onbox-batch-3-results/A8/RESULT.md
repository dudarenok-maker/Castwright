# A8 · Batch the QA re-record loops (plan 228): on-box result

- **Run date:** 2026-12-03, 21:24 to 21:50 UTC (local 2026-12-04, 08:24 to 08:50, UTC+11). Ticket #4936, parent #4926.
- **Lane:** `claude`.
- **Hardware used:** one RTX 4070 Laptop, 8188 MiB, driver 621.01. No second card. 16 logical CPUs, about 64 GB RAM.
- **Versions:** commit `be3488ef` on `chore/ops-onbox-batch-3`. The server ran the existing production build stamped `388db2f0` (only `docs/` differs between the two), which sits on `main` @ `1567fb10`. `origin/main` was `d79f73f0` and was **not** run; it differs in `synthesise-chapter.ts`, `routes/generation.ts` and the sidecar `main.py`. App 1.15.0, Node v24.22.3, torch 2.11.0+cu128, qwen-tts 0.1.1, faster-whisper 1.2.1.
- **Models:** `qwen3-tts-0.6b` (`Qwen3-TTS-12Hz-0.6B-Base`) for synthesis; Whisper `small`, `cuda:0`, `int8_float16`. Ollama had nothing loaded.
- **Ports and pids:** server 8210 (pid 6704), sidecar 9130 (pids 25244 / 36840 / 40052).

## Setup actually used

- **GPU baseline:** `nvidia-smi` 0 MiB used before the start.
- **Start:** `node scripts/start-app-prod.mjs` with `LAN_HTTPS=0` and `USER_SETTINGS_FILE` pointing at a scratch copy of the shared `~/.castwright/user-settings.json`. Changed in the copy: `qa.asr.device=cuda`, `qa.asr.maxRerecords=2`, `sidecarUrl=http://localhost:9130` (the shared file names port 9000), `backupEnabled=false`, `allowCloudFallback=false`. Already in the shared file: `qa.asr.enabled=true`, `qa.asr.model=small`. The registry help text suggests capping the Whisper model at `base` on an 8 GB card; the box's own `small` was kept, and it fitted. Signal-QA re-records were at the default of 2.
- **Book:** "The Coalfall Commission" (English, series "Coalfall Saga") in this worktree's workspace. All 16 cast rows already carried a Qwen voice.
- **Render:** `POST /api/books/castwright__coalfall-saga__the-coalfall-commission/generation` with `{"chapterIds":[N],"modelKey":"qwen3-tts-0.6b","force":true}`, chapter 3 and then chapter 4. A first POST was rejected (`modelKey must be a supported TTS model id`) because the probe's header quoting was wrong; nothing rendered.
- **Host load:** another queue lane (#4999, worktree `wt-4320-take-commit-protocol`) was running a 12-shard vitest suite during the run. Windows `cleanmgr` was also active. CPU load sampled during chapter 4 (47 samples from 21:34:21 UTC): average 97 %, minimum 82 %, 36 samples at 95 % or higher (`cpu-samples.csv`). The figures below were therefore taken on a busy CPU, not a quiet box. No other process used CUDA compute (`nvidia-smi --query-compute-apps` listed this sidecar and `steam.exe`).
- **Earlier attempt:** a run that claimed this ticket on 2026-11-29 left no results file. The workspace telemetry holds its one chapter 3 record (RTF 1.69, `rerecordRtf` 0; first line of `resource-telemetry.jsonl`). It is not used for the verdict.

## Owed bullets

### 1. "Regenerate a QA-flagging Qwen chapter whose cast has working Qwen voices throughout, with `qa.asr.device=cuda` …": **PASS**

Chapter 4, "Chapter Two — The Pour", 174 lines. The app's own render line (`server-excerpt.txt`):

```
2026-12-04 08:46:51.736 [generation] chapter 4 "Chapter Two — The Pour" rendered: lines=174 groups=175 audio=786.0s synth=799.3s rtf=1.02 (0.98x realtime); run: 1 ch, rtf=1.02, 4.5 ch/hr
```

**RTF 1.02**, inside the ticket's reading of "near ~1.2" (1.0 to 1.5 inclusive). `GET /api/generation/stats` agrees: `rtf 1.0169`, `rerecordRtf 0.0525`, `verifyRtf 0.1295` (`generation-stats.json`).

**It was a QA-flagging chapter, and both re-record loops ran** (`segment-qa-summary.json`, `sidecar-excerpt.txt`):

| Loop | Line | Re-record call in the sidecar log | Final verdict |
|---|---|---|---|
| Signal QA (`qaRetries: 1`) | group 9, `maerin-the-reeve` | `08:44:19.766 qwen synth: … text_len=115 … gen_ms=27718 audio_ms=7200 rtf=3.85` | `ok` |
| ASR content QA (`asrRetries: 1`) | group 134, `narrator` | `08:46:14.445 qwen synth: … text_len=14 … gen_ms=13565 audio_ms=1440 rtf=9.42` | `ok`, WER 0 |

Each round had **one** line pending, so each re-record was a single-item call and this run has no multi-line batched re-record round to quote. The RTFs 3.85 and 9.42 are those one-line rounds. Together they cost 41.3 s of the 799.3 s. Multi-line re-record rounds are the 2026-09-06 evidence already under "Proven so far" (0.87, 0.88, 1.24) and were not re-run.

The initial synth batches of chapter 4:

| Local time | Items | gen_ms | audio_ms | RTF |
|---|---|---|---|---|
| 08:35:46 | 17 | 159283 | 168400 | 0.95 |
| 08:37:49 | 3 | 122487 | 44160 | 2.77 |
| 08:39:52 | 26 | 122795 | 186880 | 0.66 |
| 08:41:17 | 32 | 84553 | 155680 | 0.54 |
| 08:42:00 | 32 | 42436 | 44880 | 0.95 |
| 08:43:04 | 32 | 64848 | 110560 | 0.59 |
| 08:43:51 | 32 | 46971 | 72720 | 0.65 |

One more single-item call (`text_len=22`, 11.6 s) preceded them.

**Working Qwen voices throughout, no Coqui fallback:**
- Terminal event: `"audioEngines":{"qwen":11}` for chapter 4 (`sse-terminal-events.txt`). No segment carries a fallback marker.
- **Zero Coqui loads.** The only Coqui/XTTS lines in this run's sidecar and server logs are start-up ones (device probe, import-order pin, `PRELOAD_COQUI is not set`, `PRELOAD_COQUI=0`, the voice-catalogue check). No health sample showed `model_loaded` true.
- Every synth and transcribe request returned 200: 9 `/synthesize-batch`, 5 `/synthesize`, 222 `/transcribe` across both chapters (`sidecar-access-counts.txt`).

**Co-residency on 8 GB:** Qwen 0.6B and CUDA Whisper were both loaded on 37 of the samples taken during chapter 4. Peaks in that window: `nvidia-smi` 3611 MiB used, sidecar `vram_reserved_mb` 3596.6, `committed_mb` 24614 (`vram-samples.csv`).

### Chapter 3, rendered first: not counted

```
2026-12-04 08:32:41.323 [generation] chapter 3 "Chapter One — The Knock" rendered: lines=47 groups=48 audio=193.1s synth=337.6s rtf=1.75 (0.57x realtime); run: 1 ch, rtf=1.75, 10.7 ch/hr
```

**RTF 1.75, above the band.** It does not meet the bullet's precondition: all 47 checked lines passed signal QA and ASR gave 42 `ok`, 5 `inconclusive` and no drift, so nothing was re-recorded (`rerecordRtf 0`). For the fold run, what the log shows about that figure:

- It was the first render after the start, so it includes the cold Qwen load and a first line that took 24.3 s for 4.1 s of audio.
- One single-item call (`text_len=287`) took 63.7 s for 17.4 s of audio.
- The two batches ran at 0.86 and 1.13.
- Verification was 0.28 of audio length, including a Whisper load of about 27 s.

The chapter is short (193 s of audio), so these fixed and single-item costs weigh heavily. That explanation is an inference; chapter 3 was not re-rendered warm. Anyone who reads "the app's own per-chapter RTF" as having to hold for short chapters too should note that this one did not.

## Not seen

- A quiet-CPU figure. The box was contended for the whole of chapter 4.
- A multi-line re-record round in this run.
- Any audio by ear.
- The two-GPU setup the row's 2026-09-24 note mentions; this was a single card.

## Teardown

Sidecar unload requested, then `node scripts/stop-app.mjs`. Pids 6704, 25244, 36840 and 40052 gone, nothing listening on 8210 or 9130 (the script printed a `still listening on :9130` warning; the check 10 s later found nothing), samplers stopped, `nvidia-smi` 0 MiB used. The scratch settings copy was deleted. Chapters 3 and 4 audio in this worktree's workspace was overwritten by the forced renders.

**Row verdict: DISCHARGE**
