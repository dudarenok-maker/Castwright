# A27 · Sidecar auto-scaled recycle thresholds (#2179, PR #2210): on-box result

- **Run date:** 2026-12-03, 23:08 to about 23:55 UTC (local 2026-12-04, 10:08 to 10:55, UTC+11). Ticket #4939, parent #4926. Log times below are local.
- **Lane:** `claude`.
- **Hardware used:** one RTX 4070 Laptop, 8188 MiB (torch total 8,585 MB), driver 621.01. About 64 GB RAM. No second card.
- **Versions:** commit `2ec3bbdf` on `chore/ops-onbox-batch-3`. The server ran the existing production build stamped `388db2f0` (`git diff 388db2f0 HEAD -- . ':!docs'` is empty). `origin/main` was `d79f73f0` and was **not** run; it differs in the sidecar `main.py` and `routes/generation.ts`, and a search of that diff for recycle and VRAM-threshold lines found none. App 1.15.0, Node v24.22.3, torch 2.11.0+cu128, qwen-tts 0.1.1.
- **Models:** Qwen `1.7b` Base for both counted renders. Coqui XTTS and Qwen 0.6B were used only in the first, uncounted attempt.
- **GPU baseline:** `nvidia-smi` 0 MiB used before the start; the only compute-app entry besides this sidecar was `steam.exe`. Ollama had nothing loaded.
- **Ports:** server 8210, sidecar 9130.

## Setup actually used

- `server/.env` holds only `PORT`, `WORKSPACE_DIR`, `LOCAL_TTS_PORT` and `GEMINI_API_KEY`. None of `SIDECAR_RESTART_MB`, `SIDECAR_VRAM_RECYCLE_SOFT_MB`, `SIDECAR_VRAM_RESTART_MB` is present, and no `SIDECAR_*` variable was in the shell.
- Start: `node scripts/start-app-prod.mjs` with `LAN_HTTPS=0` and `USER_SETTINGS_FILE` pointing at a scratch copy of the shared user settings. Changed in the copy: `sidecarUrl=http://localhost:9130`, `backupEnabled=false`, `allowCloudFallback=false`, `qa.asr.enabled=false`. No threshold was changed. The copy was deleted afterwards.
- Startup line, quoted (`sidecar-excerpt.txt`):

```
2026-12-04 10:10:25.505 [sidecar] sidecar memory watchdog started (warn/reclaim at 8192MB rss; host soft-recycle at DISABLED, process-recycle at 47583MB committed; VRAM soft-recycle at 7727MB reserved, process-recycle at 8414MB reserved).
```

- Book: "The Coalfall Commission", chapters 3 (47 lines) and 4 (174 lines), `POST /api/books/castwright__coalfall-saga__the-coalfall-commission/generation` with `{"chapterIds":[...],"modelKey":"qwen3-tts-1.7b","force":true}`. This is the multi-chapter form of the route, not the queue dispatcher. Both ids render under one job, in book order.

### What pushed the VRAM, and why

Both VRAM ceilings are compared with the sidecar's own `torch.cuda.memory_reserved()` on the current card (`_cuda_vram_mb`, `_memory_watchdog`). An outside ballast process would not move that figure, so none was used.

- The 1.7B render alone peaked at 6,346 MB reserved (run 1 below).
- Stacking more models was refused by the app's capacity admission: `{"noCapacity":true,"neededMb":6144,"deviceKey":"cuda:0"}` for Qwen 1.7B on top of 0.6B, and `{"noCapacity":true,"neededMb":3584,"deviceKey":"cuda:0"}` for Coqui on top of 1.7B.
- The pressure therefore came from **real Qwen 1.7B batch synthesis inside the sidecar**: `push.py.txt` posts one `/synthesize-batch` of 32 items of Coalfall text directly to the sidecar while the app's chapter render was in progress. These calls went to the sidecar, not through an app route. Sizes: 4,880 chars (soft leg), then 5,671 and 6,487 chars (hard leg) (`push-output.txt`).
- First attempt (not counted): a 0.6B render with Coqui loaded into it reached about 3.85 GB reserved between batches. The stack was then restarted.

## Owed bullets

### 1. "Drive reserved VRAM on the sidecar's card up toward the 90 percent soft threshold …": **PASS**

**Control (run 1, 10:16:37 to 10:31:15).** The same two chapters with no added pressure. 781 one-second samples: one listening pid (29784), `recycle_pending` False in all of them, peak reserved 6,346 MB, below 7,727. Chapter 3 completed at 10:21:01, chapter 4 followed in the same process and completed at 10:31:09. There was no `POST /recycle` at that boundary; the whole session's access log has exactly one (`sidecar-access-excerpt.txt`), and it belongs to run 2.

**Run 2.** `health-1-idle-before.json` is the idle reading of the first start (`recycle_pending: false`, reserved 0). During chapter 3, with the first pressure batch in flight:

```
2026-12-04 10:32:49.699 [sidecar] sidecar reserved VRAM 7881MB crossed the SOFT recycle threshold 7727MB (hard ceiling 8414MB, card 8585MB) — surfacing recycle_pending so the server recycles at the next chapter boundary before the pool spills into host RAM. No exit here.
```

`/health` one second later (`health-2-soft-recycle-pending.json`, pid 29784):

```
"recycle_pending":true, "inflight_synth":2, "vram_reserved_mb":7881.097216, "vram_total_mb":8585.216, "vram_restart_mb":8413.51168
```

**No mid-chapter exit.** From 10:32:50 to 10:38:26 all 292 samples show the same pid with `recycle_pending` True. Chapter 3 went on synthesising after the pressure batch returned at 10:34:33 (its own batches are logged at 10:35:42, 10:37:12 and 10:38:18) and finished. The recycle came at the boundary:

```
2026-12-04 10:38:27.549 [generation] chapter 3 "Chapter One — The Knock" rendered: lines=47 groups=48 audio=189.7s synth=405.7s rtf=2.14 (0.47x realtime); run: 2 ch, rtf=1.02, 7.1 ch/hr
INFO:     127.0.0.1:53204 - "POST /recycle HTTP/1.1" 202 Accepted
2026-12-04 10:38:27.576 [sidecar] sidecar committed memory 25236MB breached the restart limit 25236MB — draining 0 in-flight synth (grace 180000ms) then self-exiting (code 43) so the server respawns a fresh process. …
2026-12-04 10:38:27.579 [sidecar] sidecar recycle: in-flight synth drained — self-exiting now.
2026-12-04 10:38:32.393 [sidecar] child exited (code=43, signal=null) at 2026-12-04 10:38:32.393
2026-12-04 10:38:34.411 [sidecar] spawned pid=30944 (…, modelKey=qwen3-tts-1.7b)
```

Chapter 3's terminal event is `chapter_complete` with `"audioEngines":{"qwen":5}` (`sse-events.txt`). Chapter 4 then started on the new process (listening pid 25580). `health-3-after-soft-recycle.json`: `recycle_pending:false`, reserved 3,917 MB, committed 9,115 MB.

The "committed memory 25236MB breached the restart limit 25236MB" wording is what `POST /recycle` logs: the route passes the current commit as both value and limit. It was not a RAM ceiling trip.

### 2. "Then, if the soft recycle did not relieve the pressure, continue toward the 98 percent hard threshold (8,414 MB) …": **PASS**

The first soft recycle did relieve the pressure. To reach the case where it does not, pressure was added again in the respawned process, in the middle of chapter 4, where the next boundary was many minutes away. Steps: 5,671 chars peaked at 7,653 MB (no flag); 6,487 chars crossed both lines.

```
2026-12-04 10:46:48.570 [sidecar] sidecar reserved VRAM 8309MB crossed the SOFT recycle threshold 7727MB (hard ceiling 8414MB, card 8585MB) — surfacing recycle_pending so the server recycles at the next chapter boundary before the pool spills into host RAM. No exit here.
2026-12-04 10:47:18.980 [sidecar] sidecar reserved VRAM 8437MB breached the restart limit 8414MB — draining 2 in-flight synth (grace 180000ms) then self-exiting (code 43) so the server respawns a fresh process. Completed chapters are skipped (srv-16); the in-flight chapter finishes here or is re-rendered by the server (srv-17c). Raise the ceiling to recycle less often.
2026-12-04 10:50:19.173 [sidecar] sidecar recycle: drain grace 180000ms expired with 1 synth still in-flight — self-exiting anyway (the server re-renders the in-flight chapter).
2026-12-04 10:50:23.502 [sidecar] child exited (code=43, signal=null) at 2026-12-04 10:50:23.502
2026-12-04 10:50:25.547 [sidecar] spawned pid=30700 (…, modelKey=qwen3-tts-1.7b)
2026-12-04 10:50:25.569 [generation] chapter 4 (04-chapter-two-the-pour): sidecar unavailable mid-synth (recycle/respawn) — riding out the respawn, re-attempt 1/2 (preserving completed groups).
```

- **Self-exit, not an out-of-memory failure.** Exit code 43. A search of this session's lines in `tts.err.log` and `server.err.log` for `OutOfMemory`, `out of memory` and `VRAM SPILL` found nothing. The pressure batch in flight at the trip drained and returned HTTP 200 at 10:49:23. Every saved `/health` reading shows `poisoned: false`.
- **Readings.** Peak reserved 8,437 MB; peak `nvidia-smi` 7,909 MiB; 0 MiB at 10:50:20, once the process had gone. The probes kept answering through the leg (largest gap between samples from 10:46:00 to 10:50:30: 3 s).
- **Sampling lag.** Reserved VRAM was already above 7,727 MB from 10:46:42, about 6 s before the flag was raised. The watchdog evaluates every 15 s.
- **Recovery.** The server rode out the respawn and chapter 4 resumed: progress went from line 49 to line 52 of 174, with a new batch logged at 10:53:30. `health-6-after-hard-exit.json`: `recycle_pending:false`, `poisoned:false`, reserved 5,390 MB.
- **Control.** Run 1 and the 5,671-char step stayed under 8,414 MB with no hard exit.
- The drain grace ran out partly because of this test: the injected batch held the Qwen synth lock for about 124 s of the 180 s, leaving the app's own batch too little time. This is an inference from the timings.

The RAM-ceiling crossing is not owed (owner ruling 2026-11-28, #4953) and the row text in this worktree no longer lists it. It was not attempted.

## Not seen, and things to know

- **Committed memory incidentally went above 47,583 MB.** 15 samples between 10:48:41 and 10:49:18 read above it (peak 48,095 MB), during the drain, after the VRAM hard exit had already been scheduled (10:47:18). A second restart cannot be scheduled then. This is not offered as RAM-ceiling evidence. A repeat of the hard leg with batches this size should expect host commit that high.
- Neither threshold was reached by an ordinary app render alone: pressure needed a direct sidecar batch.
- Chapter 4 of run 2 was **not** rendered to completion. The stack was stopped after it was seen to resume.
- The queue-dispatcher path (one POST per chapter) was not driven.
- `nvidia-smi` is a card-level figure; the thresholds act on torch's reserved figure. No audio was checked by ear.
- No defect was filed.

## Evidence files

`sidecar-excerpt.txt`, `sidecar-access-excerpt.txt`, `server-excerpt.txt`, `sse-events.txt`, `samples.csv` (health and `nvidia-smi`, about once a second; the first start, the restart and both recycles), `health-1` to `health-6` JSON, `health-transitions.jsonl`, `push.py.txt`, `push-output.txt`, `sampler.py.txt`.

## Teardown

A pause request returned 404 (wrong route) and a Qwen unload did not answer within 60 s. `node scripts/stop-app.mjs` then stopped server pid 39344; the sidecar (spawned pid 30700, listening pid 29724) had exited with it. The script printed `still listening on :9130`; a check 10 s later found nothing listening on 8210 or 9130, no leftover server, sidecar, sampler, pressure or curl process, `nvidia-smi` 0 MiB, and `ollama ps` empty. The earlier stack (server 25152, sidecar 40916 / 39384) was stopped the same way. The forced renders overwrote audio in this worktree's workspace, and 1.7B-native voice prompts were derived into its `voices/qwen`.

**Row verdict: DISCHARGE**
