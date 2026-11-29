# A7 · Design full cast, bulk Qwen voice design (plan 195): on-box result

- **Run date:** 2026-11-29, 07:11 to 07:55 UTC (local 18:11 to 18:55, UTC+11). Ticket #4935, parent #4926.
- **Lane:** `claude`.
- **Hardware used:** one RTX 4070 Laptop, 8188 MiB, driver 621.01. No second card.
- **Versions:** commit `388db2f0` on `chore/ops-onbox-batch-3` (results files only on top of `main` @ `1567fb10`; `origin/main` was `d5b80b29` and was not run), app 1.15.0, Node v24.22.3, torch 2.11.0+cu128, qwen-tts 0.1.1, `Qwen3-TTS-12Hz-1.7B-VoiceDesign` and `Qwen3-TTS-12Hz-0.6B-Base`, Ollama 0.40.5 with `qwen3.5:4b` (`2a654d98e6fb`).
- **Setup:** one run shared with A6; the production start, ceilings, settings and cast are described in `../A6/RESULT.md`.
- **Sibling book:** "The Coalfall Commission II" (same author and series), written by the same script: `sela` (same id as in book I, undesigned) and a hand-added `oren-ferrier` (copied from `hart`, with a new persona). The control run for bullet 1 added a third, persona-less row `probe-nopersona`.
- **Browser:** headless Chromium (Playwright from the worktree). The top-bar pill read `Halted` throughout; its popover showed that this is an **analysis** halt (`Gemma 4 31B returned 503`, apparently left in the workspace by an earlier E110 run), with the design row separately reading `Designing · 1/12`.

## Owed bullets

### 1. "The terminal summary counts (designed, failed, skipped) are correct …": **PASS**

- **Main run:** `{"type":"idle","done":12,"total":12,"skipped":0,"clonedSkips":[],"failures":[]}`, toast `Designed 12.` (the toast leaves out zero counts). Disk: 12 new voices plus the narrator's, 13 of 13 with `.pt` (`../A6/bulk-design-sse.txt`).
- **Control, so that all three counters are non-zero** (07:42:47 to 07:43:58): one designable character, one already designed, one with no persona while `analyzer.personaGeneration.localModel` pointed at a tag that does not exist. This was an injected fault. The job was started with `POST …/cast/design` and explicit `characterIds`, because the app's button only sends characters that need a voice; the cast page was then reloaded and re-subscribed to the live job.
  - Stream: `{"type":"idle","done":1,"total":3,"skipped":1,…,"failures":[{"characterId":"probe-nopersona",…}]}`
  - Toast: `Designed 1 · 1 failed · 1 skipped. Ollama http://localhost:11434 returned 404 Not Found: {"error":"model 'oe-missing-persona-model:none' not found"}` (`counts-control-toast.png`)
  - Cast afterwards: `oren-ferrier` has a new voice, `sela` keeps `qwen-lTt50HWk5aBulSD-cdyK7`, `probe-nopersona` has none (`counts-control-and-propagation-events.jsonl`).

### 2. "Series propagation reaches a sibling book, for a shared, undesigned character.": **PASS**

- Before the run, `sela` had no Qwen voice in either book.
- The bulk job designed `sela` in book I: server log `18:28:47.952 [qwen-voice] … character=sela voiceId=qwen-staging-ffYHqT1JmeZvdaFft2WkP → cached …`.
- Book II's `cast.json` was written at 07:28:48.2 UTC. Both books then held `overrideTtsVoices.qwen.name = qwen-lTt50HWk5aBulSD-cdyK7` and `voiceUuid = lTt50HWk5aBulSD-cdyK7`.
- A fresh load of book II's cast page after the run showed `Sela … qwen-lTt50HWk5aBulSD-cdyK7 · Designed voice … Designed` (`sibling-book-after-bulk.png`).
- **Control:** on that same load `Oren Ferrier`, who is not in book I, still read `Needs voice`.
- Seen once: pages already open did not update. Tab 1's voice-library side panel still showed book II's Sela as not designed when the terminal toast appeared, and tab 2 (loaded at 07:26:46, before the design) still showed `Needs voice` at 07:33.

### 3. "VRAM headroom holds for the whole 12-character run …": **PASS**

Sampled every 5 s from 07:21:42 to 07:41:21 UTC: 224 samples, 218 with a sidecar `/health` answer (`vram-samples-bulk-window.csv`).

| Reading | Min | Max | Limit reported by the sidecar |
|---|---|---|---|
| `committed_mb` | 3090.9 | 15298.6 | `mem_restart_mb` 47582.8 |
| `vram_reserved_mb` | 0 | 5830.1 | none stated by the row (`vram_restart_mb` 8413.5) |
| `nvidia-smi` used, MiB | 0 | 5781 | 8188 total, free never below 2168 |
| `inflight_synth` | 0 | 1 | |

- No `out of memory`, `OutOfMemory` or CUDA error line in this run's part of `server.log`, `server.err.log`, `tts.log` or `tts.err.log`. `poisoned=false` and `recycle_pending=false` on every answered sample. The job reached 12/12.
- **Beside a resident Ollama: only for the first five minutes.** `qwen3.5:4b` was loaded before the start (`keep_alive` 60m, context 131072). `/api/ps` reported it with 5170 MB in VRAM on 61 samples, 07:21:43 to 07:26:44, covering the first two characters' designs. It was gone after the second tab's request (07:26:46, phase `freeing-vram`). While both were loaded `nvidia-smi` used peaked at 5667 MiB and `vram_reserved_mb` at 5775.6. Those figures and Ollama's 5170 MB cannot all be dedicated memory on an 8 GB card, so part was probably paged to shared memory (an inference, not measured).
- **Six `/health` samples got no answer within the sampler's 4 s limit**, 07:31:10 to 07:32:30, while the sixth character (`ivo`, the slowest at 213.5 s) was designing and the second tab's request was retrying. The cause was not established.
- The refusals in bullet 4 are the app's capacity refusals (HTTP 503), not CUDA out-of-memory errors.

### 4. "A second-tab single "Design & preview" request against a sibling book's character … serialises correctly and then resolves with a result or a visible error.": **PASS** (read the note)

- Sent from a second browser context at 07:26:46.7 on book II, `oren-ferrier`, with the bulk job at 2/12: `POST …/oren-ferrier/design-voice/stream`, HTTP 200. Button `Designing voice…`, disabled; server status `phase: freeing-vram` (`second-tab-waiting.png`, `second-tab-events.jsonl`).
- It did not run alongside the bulk work: `tts.log` holds 130 `POST /qwen/design-voice … 503` lines in this run, 125 of them from one client port with no successful request in that stretch, and none from the port the bulk job's successful designs came from. `inflight_synth` never exceeded 1. The bulk job lost no character.
- **Resolved with a visible error** after about 373 s (07:32:59.96, bulk at 5/12). Toast and stream (`second-tab-resolved.png`, `second-tab-response.txt`):

  ```
  data: {"type":"error","code":"design_failed","message":"Not enough GPU memory for qwen (745MB). The standard Qwen voice model is loaded — It is in use by the voice design in progress — wait for the design to finish, then try again."}
  ```

- The button returned to `Design & preview`, enabled. No voice was written for `oren-ferrier`.
- **Control:** the same character and persona designed successfully with the card free (07:42:47 to 07:43:58, in bullet 1's control run, through the bulk route).
- **Note for the fold run.** The request did **not** queue and take a turn between bulk characters. It retried against the capacity refusal for about six minutes and gave up while the bulk job was still running. This is scored PASS because the second design never ran beside the bulk one and the bullet accepts "a result or a visible error". If "serialises" is meant to mean "waits its turn and then runs", that was not seen.

### 5. "Rows flip: each character's cast row flips to "Designed" as the run designs it.": **PASS**

- Twelve flips, one row at a time, in queue order, from 07:24:41 to 07:41:20; `Needs voice` fell from 12 to 0 one step at a time (`row-flips.txt`).
- The six flips compared with the server's `cached` log line (`coalfall-dragon`, `master-oduvan`, `wren`, `sela`, `tam-hollis`, `ivo`) each showed in the page within 2 s of it.
- **Control:** rows not yet designed kept reading `Needs voice` (`rows-at-done-1.png`, `rows-at-done-7.png`, `rows-at-done-11.png`, `rows-final.png`).

### 6. "Designed voices survive an attempted re-analysis … an attempted re-analysis of the book answers 409 …": **FAIL** (#5001)

- **During the run** (07:36:47, 7/12), `POST /api/manuscripts/mns_oe4935book1/analysis {"fresh":true}`: refused, but with **HTTP 200** and `{"kind":"error","code":"design_in_progress",…}` on the event stream (`reanalysis-during-run.txt`).
- **After the run** (07:44:28), same request: **`HTTP/1.1 200 OK`**, then `Discarded cached progress — starting from scratch.` The analysis ran to `main run drained` at 07:51:34 and rewrote `cast.json` (`reanalysis-after-run.txt`, which holds the first 150 s of the stream).
- **The voices did survive:** all 13 voiced rows kept the same voice, 13 of 13 `.pt` files present (`reanalysis-voices-after.txt`). The cast went from 13 to 16 rows; the 3 new ones (`maerin-the-reeve`, `duvan`, `unknown-male`) have no voice.
- The route's only design-related refusal is the live-job check, so this looks intended. #5001 asks the owner to choose between changing the route and changing the criterion.

## Cleanup

- Server stopped with `npm run stop:prod`. It warned that 9130 was still listening; a check moments later found no listener on 8210 or 9130 and none of the recorded pids alive.
- Sampler, browser driver and headless browsers ended. `ollama ps` empty. `nvidia-smi` 0 MiB used (Steam listed as a client).
- The `.venv` and `voices` junctions were absent at the start; this run created them and removed the two links at the end.
- Left behind, all git-ignored: the build output, and the two test books and their voices in the worktree's `castwright-workspace`.

**Row verdict: KEEP — still owed: bullet 6 (an attempted re-analysis answers 409), FAIL: it answers 200 during and after the run, though the designed voices survive (#5001)**
