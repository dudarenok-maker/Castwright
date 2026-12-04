# A14 · Real-book QA/badge agreement after the loudness measurement hoist (plan 274): on-box result

- **Run date:** 2026-12-03, 21:54 to 22:31 UTC (local 2026-12-04, 08:54 to 09:31, UTC+11). Ticket #4937, parent #4926.
- **Lane:** `claude`.
- **Hardware used:** one RTX 4070 Laptop, 8188 MiB, driver 621.01. No second card.
- **Versions:** commit `4713b49c` on `chore/ops-onbox-batch-3`. The server ran the existing production build stamped `388db2f0` (only `docs/` differs between the two), which sits on `main` @ `1567fb10`. `origin/main` was `d79f73f0` and was **not** run; between the two, `finalize-chapter-write.ts` changes only per-segment `renderedModelKey` stamping and a comment, not the loudness or QA code. App 1.15.0, ffmpeg 8.1.1, headless Chromium 159.0.8154.6.
- **Engine and models:** Kokoro (`kokoro-v1`) for all counted renders. The sidecar also had Qwen preloaded.
- **Ports and pids:** server 8210 (pid 35964), sidecar 9130 (pids 11132, 37684, 5424).

## Setup actually used

- **GPU baseline:** `nvidia-smi` 0 MiB used before the start, 0 MiB after the stop. `steam.exe` was the only other compute-app entry. Samples during the run: 6213 MiB at about 22:14 UTC and 7873 MiB after the last render, the latter with Kokoro and Qwen both loaded in this sidecar.
- **Start:** `node scripts/start-app-prod.mjs` with `LAN_HTTPS=0` and `USER_SETTINGS_FILE` pointing at a scratch copy of the shared `~/.castwright/user-settings.json` (API keys removed, `sidecarUrl=http://localhost:9130`, `backupEnabled=false`, `allowCloudFallback=false`). The shared file's SHA-256 was the same before and after the settings changes. **Stop:** `POST :9130/unload`, then `npm run stop:prod`; afterwards nothing listened on 8210 or 9130 and none of the four pids existed.
- **Book:** "The Coalfall Commission" in this worktree's workspace: **2 included chapters** (ids 3 and 4; 47 and 174 lines). Ids 1 and 2 are title entries already marked `excluded` in the book state and were not rendered.
- **Engine switch:** the first POST with `modelKey: kokoro-v1` still rendered chapter 3 on Qwen, because every cast row carries its own `ttsEngine: qwen`. That run was paused (`POST …/generation/pause`) after chapter 3 and is not counted below (its chapter 3: QA `ok`, true peak -0.4, no reason). All cast rows were then set to `kokoro` through the app's own `PUT …/state` `cast` slice (`cast.mjs.txt`) and restored the same way at the end; the restored `characters` compare identical to the saved copy.
- **Generation path:** `POST /api/books/castwright__coalfall-saga__the-coalfall-commission/generation` with `{"chapterIds":[3,4],"modelKey":"kokoro-v1","force":true}`.

| Pass | Loudness settings (via `PUT /api/config`) | Content QA (ASR, CPU) | POST (UTC) to chapter 4 done | Audio |
|---|---|---|---|---|
| default | target -16 LUFS, ceiling -1.5 dBTP (defaults) | on (box setting) | 22:04:57 to 22:19:45, 14 min 48 s | 171.5 s + 723.6 s |
| hot | `audio.loudnorm.targetLufs=-5`, `audio.loudnorm.truePeak=0` | off (`qa.asr.enabled=false`, for time) | 22:20:15 to 22:24:24, 4 min 9 s | same lengths |
| control | back to -16 / -1.5 | off | 22:25:01 to 22:29:35, 4 min 34 s | same lengths |

The hot pass is the deliberate provocation the ticket allows: two settings the app exposes, no data file edited. The QA clip threshold stayed at its default -0.1 dBTP.

## Owed bullets

### 1. "Render a full book with any engine. For every chapter, confirm the Suspect badge's true-peak reason (when present) and the Listen-view loudness badge's dBTP figure quote the same number.": **PASS**

"QA reason" is the `audioQa.reasons` entry from `GET …/state`; "badge figure" is `chapterLufs[id].tp` from the same response, formatted as the badge formats it (`toFixed(1)`).

| Pass | Chapter | QA status | QA reason figure | `audioQa.truePeakDb` | Badge figure (dBTP) | Equal? | ffmpeg re-measure of the MP3 |
|---|---|---|---|---|---|---|---|
| hot | 3 "Chapter One — The Knock" | suspect | **1.50** | 1.5 | **1.5** | **yes** | 1.5 |
| hot | 4 "Chapter Two — The Pour" | suspect | **1.70** | 1.7 | **1.7** | **yes** | 1.7 |
| default | 3 | ok | none | -1.0 | -1.0 | no reason to compare; raw values equal | not run |
| default | 4 | ok | none | -0.3 | -0.3 | no reason to compare; raw values equal | not run |
| control | 3 | ok | none | -0.9 | -0.9 | no reason to compare; raw values equal | -0.9 |
| control | 4 | ok | none | -0.3 | -0.3 | no reason to compare; raw values equal | -0.3 |

The two quoted figures differ only in printed decimals (`toFixed(2)` in the reason, `toFixed(1)` on the badge); the value is the same.

**Rendered Listen view** (headless Playwright, `listen.mjs.txt`). The visible pill shows LUFS; the dBTP figure is in the badge's hover title, and the Suspect reason is in the Suspect pill's hover title. Both titles below were read from the rendered DOM. A native tooltip does not appear in a headless screenshot, so the screenshots show the pills only.

Hot pass (`listen-hot.png`, `listen-hot.json`; both rows show a "Suspect" pill):

```
ch3 loudness badge "−14.4 LUFS" title: Off target — −14.4 LUFS (target -5 LUFS). LRA 4.2 LU, true peak 1.5 dBTP. Measured 12/4/2026, 9:20:35 AM
ch3 Suspect title:                     Clipping — true peak 1.50 dBTP reaches the -0.1 dBTP ceiling.
ch4 loudness badge "−14.8 LUFS" title: Off target — −14.8 LUFS (target -5 LUFS). LRA 3.4 LU, true peak 1.7 dBTP. Measured 12/4/2026, 9:24:10 AM
ch4 Suspect title:                     Clipping — true peak 1.70 dBTP reaches the -0.1 dBTP ceiling.
```

**Control** (`listen-control.png`, `listen-control.json`; no Suspect pill on either row):

```
ch3 loudness badge "−16.1 LUFS" title: On target — −16.1 LUFS (target -16 LUFS). LRA 3.6 LU, true peak -0.9 dBTP. Measured 12/4/2026, 9:25:25 AM
ch4 loudness badge "−16.6 LUFS" title: On target — −16.6 LUFS (target -16 LUFS). LRA 3.8 LU, true peak -0.3 dBTP. Measured 12/4/2026, 9:29:21 AM
```

All six `chapterLufs` records in `api-default.json`, `api-hot.json` and `api-control.json` read `"measurementSource": "ebur128"`, so each badge figure is a real measurement and not the loudnorm fallback.

## Observations, outside the criterion

- At default settings no chapter raised a true-peak reason, although the measured peaks (-1.0, -0.3, -0.9, -0.3) are all above the -1.5 dBTP ceiling asked of loudnorm.
- The header showed a "Halted" chip in both screenshots, after the paused Qwen run earlier in the session. `GET /api/queue` returned `{"entries":[],"paused":false,"recycling":false}`. The chip was not investigated.

## Not seen

- No audio was listened to.
- Only two chapters; the book has no more.
- The measurement-failure path and the peak-distribution item (plan 274 §6 rows 2 and 3) are not part of this row's Owed list.

## Workspace left behind

Chapters 3 and 4 of this book now hold the control pass's **Kokoro** audio at default loudness, replacing the Qwen audio from the A8 run. The cast is back on `qwen`.

## Files

- `api-default.json`, `api-hot.json`, `api-control.json`: per-chapter rows, raw `chapterLufs`, QA report.
- `listen-hot.{png,json}`, `listen-control.{png,json}`.
- `server-excerpt.txt`: the app's render lines for this session (the first line is the uncounted Qwen chapter).
- `sse-chapter-complete.txt`: six `chapter_complete` events with their `audioQa` objects: the uncounted Qwen chapter 3, default chapter 3, hot 3 and 4, control 3 and 4. The default pass's chapter 4 event is missing because the client stream hit its 570 s time limit; the server finished the chapter anyway (`server-excerpt.txt`, `api-default.json`).
- `collect.mjs.txt`, `listen.mjs.txt`, `cast.mjs.txt`: the scratch scripts used.

**Row verdict: DISCHARGE**
