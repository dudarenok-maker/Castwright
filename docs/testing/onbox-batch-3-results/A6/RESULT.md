# A6 · Bulk voice-design recycle resilience (plan 200): on-box result

- **Run date:** 2026-11-29, 07:11 to 07:55 UTC (local 18:11 to 18:55, UTC+11). Ticket #4935, parent #4926.
- **Lane:** `claude`.
- **Hardware used:** one RTX 4070 Laptop, 8188 MiB, driver 621.01. No second card.
- **Versions:** commit `388db2f0` on `chore/ops-onbox-batch-3` (results files only on top of `main` @ `1567fb10`; `origin/main` was `d5b80b29` and was not run), app 1.15.0, Node v24.22.3, torch 2.11.0+cu128, qwen-tts 0.1.1, `Qwen3-TTS-12Hz-1.7B-VoiceDesign` and `Qwen3-TTS-12Hz-0.6B-Base`, Ollama 0.40.5 with `qwen3.5:4b` (`2a654d98e6fb`).
- **Ports:** server 8210, sidecar 9130. Server pid 53584, sidecar pids 47476 / 52984 / 45444.
- Same run as A7; see `../A7/RESULT.md`.

## Setup actually used

- **GPU baseline.** At 07:13 UTC another job's sidecar `pytest` (pid 66588, from the primary checkout's venv) held the card at 5665 MiB. This run waited. At 07:18, before the server started, `nvidia-smi` read 0 MiB used.
- **Production start.** `npm run build`, then `node scripts/start-app-prod.mjs`, which is what `start-prod.bat` runs through `npm run start:prod`. The `.bat` itself was not run (it ends in `pause`). Launcher output: `[BUILD] 388db2f0 (chore/ops-onbox-batch-3)`, `[START] server pid=53584 -> logs/server.log (NODE_ENV=production)`. Added environment: `LAN_HTTPS=0` and `USER_SETTINGS_FILE` pointing at a scratch copy of the user settings.
- **Settings in that scratch copy:** `analysisEngine=local`, `defaultAnalysisModel=qwen3.5:4b`, `allowCloudFallback=false`, `backupEnabled=false`, `analyzer.ollama.model=qwen3.5:4b`, `analyzer.personaGeneration.engine=local`. The ticket says the settings file is the worktree's own; it is the shared `~/.castwright/user-settings.json`, so a copy was used.
- **Ceilings in effect.** This worktree's `server/.env` has no `SIDECAR_*` key. The sidecar reported `mem_restart_mb=47582.76` and `vram_restart_mb=8413.51`, and logged `VRAM soft-recycle at 7727MB reserved, process-recycle at 8414MB reserved`. The **primary** checkout's `server/.env` (read only) sets tighter values that were **not** in effect here: `SIDECAR_RESTART_MB=48500`, `SIDECAR_RECYCLE_SOFT_MB=37000`, `SIDECAR_VRAM_RECYCLE_SOFT_MB=7400`, `SIDECAR_VRAM_RESTART_MB=8000`. The measured peaks (committed 15298.6 MB, reserved 5830.1 MB) are below all four.
- **Cast (how 12 was reached).** The bundled sample `samples/the-coalfall-commission` (13 characters, all with a persona) was copied by a script into this worktree's workspace as book I of a series "Coalfall Saga". `state.json` was written by that script (series, `isStandalone:false`, new manuscript id), **not** through the app's series feature; `GET /api/library` then listed the series with both books. `narrator` kept its designed voice. The other 12 had `overrideTtsVoices.qwen`, `voiceUuid` and `voiceState` removed. The 2026-09-06 attempt reset 12 of a 14-character copy of the same sample.
- **Extra load.** `qwen3.5:4b` was loaded into Ollama before the start (see A7 bullet 3). A second tab sent a single design during the run (A7 bullet 4), and a re-analysis was attempted during it (A7 bullet 6).

## Owed bullets

### 1. "On the 8 GB box with the sidecar started via `start-prod.bat` … confirm the run now reaches 12/12 instead of halting at 2/12": **PASS**

- Before the click: 12 rows read `Needs voice`, button `Design full cast (12)` (`before-12-need-voice.png`, `ui-events.jsonl`).
- The click on "Base voices" sent 12 character ids with `modelKey: qwen3-tts-1.7b` at 07:21:42.830 UTC.
- Twelve `character_designed` events, then (`bulk-design-sse.txt`):

  ```
  data: {"type":"idle","done":12,"total":12,"skipped":0,"clonedSkips":[],"failures":[]}
  ```

- The job went inactive at 07:41:20 UTC, about 19 min 38 s after the start.
- Toast: `Designed 12.` (`terminal-toast-designed-12.png`).
- On disk all 13 rows had a Qwen voice with its `.pt` file (`with voice+pt: 13 of 13`, including the narrator).
- Per-character sidecar `total_ms`, in queue order: 175964, 121963, 55014, 68524, 102116, 213524, 88324, 86635, 61130, 67986, 69679, 57092 (`server-and-sidecar-excerpt.txt`).
- The 2026-09-06 halt came after character 2. This run passed that point at 07:26:43 and carried on through the third (`wren`) to the twelfth.
- **Persona engine and key.** `server/.env` had a `GEMINI_API_KEY`, the persona engine was `local`, and all 12 characters already had a persona, so no persona was generated in this run.
- **Per-character failure reporting** (the behaviour the bullet describes after #3161) was seen in A7's control run, on the **local** persona path: one character failed with its reason in the toast and the job finished the others (`../A7/counts-control-toast.png`). The **Gemini** persona-write failure path that #3161 changed was **not** exercised on the box. The bullet does not ask for a failure to be induced, only 12/12.
- No sidecar restart or recycle happened during the run (`recycle_pending=false` on every successful health sample). The forced-restart ride-out is already under "Proven so far" and was not re-run.

**Row verdict: DISCHARGE**
