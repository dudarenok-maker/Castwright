# E110: Gemini thinking-window timing measured on real chapters (#3084, wave 2)

- **Run date:** 2026-11-29 (box local UTC+11, about 16:20 to 17:18; server log stamps are local, driver stamps ending `Z` are UTC)
- **Lane:** `claude` (#4933, parent #4926)
- **Commit under test:** `4b2b3de81d42af4ee19bceb071564a347b304bc4` on `chore/ops-onbox-batch-3`, app 1.15.0. `server/src/analyzer/transports/` is the same at this branch's merge base (`1567fb10`) and on `origin/main` as fetched at the start of the run.
- **Hardware used:** this box and the hosted Gemini API with a free-tier key. No GPU work and no TTS sidecar.
- **Versions:** node v24.22.3, `@google/genai` 3.6.1; models `gemini-3.5-flash-lite`, `gemini-3.6-flash`, `gemma-4-31b-it`
- **Bugs filed:** none

## Setup actually used

- **Chapter.** One chapter, `Chapter One` (chapter id 1), built from `server/src/__fixtures__/the-coalfall-commission.md` with `build-chapter.py.txt`: the fixture's prose (119 paragraphs, 15,475 characters), then its first 31 paragraphs again. Body **19,872 characters** as built (sha256 `98d230d0…8a996ae`); the analyzer reports **`3,720 words, 19,911 characters, 1 chapter`**. Scratch file outside the repo.
- **Books.** A new standalone book per fresh run, author `E110 Measurement`, title `E110 timing <model> …`, imported through `POST /api/import` and `POST /api/books` into this worktree's workspace.
- **Settings.** Scratch `USER_SETTINGS_FILE` (`user-settings.json.txt`): engine `gemini`, `allowCloudFallback: false`, `autoStartSidecar: false`, no reasoning override. Analyzer knobs at defaults (`effective-config.txt`): `analyzer.gemini.thinkingIdleTimeoutMs = 0`, `analyzer.gemini.maxOutputTokens = 0`, `analyzer.phase0.model` and `phase1.model` empty. `GEMINI_THINKING_IDLE_MS` and `ANALYZER_MAX_OUTPUT_TOKENS` are not in `server/.env`.
- **Server.** `node scripts/dev-server.mjs` (the backend `npm start` runs), port 8210, stdout to `logs/server.log` and stderr to `logs/server.err.log`. No frontend: runs were driven with `POST /api/manuscripts/<id>/analysis` and followed on its event stream (`drive.mjs.txt`, `resume.mjs.txt`) in place of the Analysing view. Processes: `server-pids.txt`, port 8210.
- **Which window applies.** The static rule `/^gemini-(?:2\.5-(?:pro|flash)(?!-lite)|[3-9])/` makes `gemini-3.5-flash-lite` and `gemini-3.6-flash` thinking models (120 000 ms). `gemma-4-31b-it` is outside it (45 000 ms stream idle window, re-armed by each thought chunk).
- **Stage split.** The two stages ran one after the other. Request lines before `phase=1 Chapter 1/1 — Chapter One (…)` are stage 1, lines from there on are stage 2 (`stats.py.txt`).

### Runs

| Run | Model | Start (local) | Outcome |
|---|---|---|---|
| A | flash-lite | 16:26:57 | both stages completed (407 sentences; chapter flagged `attribution-incomplete`) |
| X | flash-lite (extra) | 16:32:35 | meant to be the gemma run; paused at 16:34:33. Left out of the table below |
| B1 | gemma | 16:35:03 | stage 1 failed, three 503s |
| C | 3.6-flash | 16:37:57 | both stages completed (383 sentences; chapter flagged `attribution-incomplete`) |
| B2 | gemma (fresh) | 16:57:38 | stage 1 completed on its third attempt; stage 2 failed, 503 |
| B3, B4, B5 | gemma (resume of B2) | 17:03:38, 17:05:34, 17:06:53 | stage 2 failed each time |

**Run X, and a difference from the brief.** The brief says to set the model through settings. With engine `gemini`, saving `defaultAnalysisModel` did not change the model the run used: with no `model` on the request the server takes `analyzer.gemini.model` (default `gemini-3.5-flash-lite`). Run X therefore ran flash-lite. From then on the request carried `{"model": …}`, the per-run pick (`engine=gemini model="gemma-4-31b-it"` in the log). Run A had no `model` field and ran the default, which is the model it was meant to measure. `drive.mjs.txt` is the final form of the script.

## Owed bullets

### 1. "On a 19,000–21,000-character chapter, for stage 1 and stage 2 separately, …" : NOT RUN

Five of the six model/stage cells are measured on completed stages. **`gemma-4-31b-it` stage 2 never completed**, so the bullet is not met. Times are milliseconds. "Largest" and "median" cover the numeric values only; `none` values are counted beside them.

| Model | Stage | Request attempts | `firstChunkMs` largest / median (n) | `firstAnswerMs` largest / median (n) | Largest `thoughtPartsBeforeAnswer` | `firstAnswerMs=none` | Stage completed |
|---|---|---|---|---|---|---|---|
| `gemini-3.5-flash-lite` | 1 | 2 | 5631 / 5116.5 (2) | 5631 / 5116.5 (2) | 0 | 0 | yes |
| `gemini-3.5-flash-lite` | 2 | 19 | 7299 / 2844 (18) | 7299 / 2844 (18) | 0 | 1 | yes |
| `gemini-3.6-flash` | 1 | 1 | 42723 / 42723 (1) | 56468 / 56468 (1) | 11 | 0 | yes |
| `gemini-3.6-flash` | 2 | 16 | **101683** / 32573.5 (16) | **116669** / 52732.5 (16) | 25 | 0 | yes |
| `gemma-4-31b-it` | 1 | 6 (B1 + B2) | 38185 / 31775 (3) | 81381 / 81381 (1) | 75 | 5 | yes, in B2 |
| `gemma-4-31b-it` | 2 | 12 (B2 to B5) | 28148 / 16719 (3) | 192639 / 192639 (1) | 266 | 11 | **no** |

Notes on the counts:

- Stage 2 counts include the structure pass's re-queries, which go to the same analyzer: both completed runs logged `escalated=13` (`escalationAccepted=4` flash-lite, `1` 3.6-flash). The timing line does not mark which request is which.
- Flash-lite stage 1's second request is the app's own retry (`stage-1 missed tagged speaker(s) Sela — retrying detection (attempt 2)`).
- Run X's four extra flash-lite lines (`firstAnswerMs` 1423, 1304, 1005, 1260) raise no maximum. Including them: 25 flash-lite attempts, largest 7299, median 2467.

Script output (`stats-output.txt`), measured runs:

```
gemini-3.6-flash | stage 1: request attempts=1
   firstChunkMs   n=1 largest=42723 median=42723   none=0
   firstAnswerMs  n=1 largest=56468 median=56468   none=0
   thoughtPartsBeforeAnswer largest=11
gemini-3.6-flash | stage 2: request attempts=16
   firstChunkMs   n=16 largest=101683 median=32573.5   none=0
   firstAnswerMs  n=16 largest=116669 median=52732.5   none=0
   thoughtPartsBeforeAnswer largest=25
```

The lines behind the largest values:

```
2026-11-29 16:49:55.573 [gemini] stream-timing model=gemini-3.6-flash firstChunkMs=86813 firstAnswerMs=116669 thoughtPartsBeforeAnswer=18
2026-11-29 16:51:43.283 [gemini] stream-timing model=gemini-3.6-flash firstChunkMs=101683 firstAnswerMs=106463 thoughtPartsBeforeAnswer=4
2026-11-29 16:32:09.205 [gemini] stream-timing model=gemini-3.5-flash-lite firstChunkMs=2781 firstAnswerMs=2781 thoughtPartsBeforeAnswer=0
2026-11-29 16:31:28.932 [gemini] stream-timing model=gemini-3.5-flash-lite firstChunkMs=7299 firstAnswerMs=7299 thoughtPartsBeforeAnswer=0
2026-11-29 17:02:20.174 [gemini] stream-timing model=gemma-4-31b-it firstChunkMs=31775 firstAnswerMs=81381 thoughtPartsBeforeAnswer=75
2026-11-29 17:14:39.157 [gemini] stream-timing model=gemma-4-31b-it firstChunkMs=16719 firstAnswerMs=192639 thoughtPartsBeforeAnswer=266
```

**Every `firstAnswerMs=none` line** (17):

```
[A  stage 2] 16:29:53.363 gemini-3.5-flash-lite firstChunkMs=none  thoughtPartsBeforeAnswer=0
[B1 stage 1] 16:35:05.369 gemma-4-31b-it        firstChunkMs=none  thoughtPartsBeforeAnswer=0
[B1 stage 1] 16:36:05.199 gemma-4-31b-it        firstChunkMs=none  thoughtPartsBeforeAnswer=0
[B1 stage 1] 16:37:42.302 gemma-4-31b-it        firstChunkMs=38185 thoughtPartsBeforeAnswer=2
[B2 stage 1] 16:57:39.818 gemma-4-31b-it        firstChunkMs=none  thoughtPartsBeforeAnswer=0
[B2 stage 1] 16:58:55.067 gemma-4-31b-it        firstChunkMs=16184 thoughtPartsBeforeAnswer=1
[B2 stage 2] 17:02:30.373 gemma-4-31b-it        firstChunkMs=9459  thoughtPartsBeforeAnswer=1
[B2 stage 2] 17:02:33.011 gemma-4-31b-it        firstChunkMs=none  thoughtPartsBeforeAnswer=0
[B2 stage 2] 17:03:22.180 gemma-4-31b-it        firstChunkMs=none  thoughtPartsBeforeAnswer=0
[B3 stage 2] 17:03:39.352 gemma-4-31b-it        firstChunkMs=none  thoughtPartsBeforeAnswer=0
[B3 stage 2] 17:05:06.109 gemma-4-31b-it        firstChunkMs=none  thoughtPartsBeforeAnswer=0
[B4 stage 2] 17:05:37.432 gemma-4-31b-it        firstChunkMs=none  thoughtPartsBeforeAnswer=0
[B4 stage 2] 17:05:40.024 gemma-4-31b-it        firstChunkMs=none  thoughtPartsBeforeAnswer=0
[B4 stage 2] 17:06:45.347 gemma-4-31b-it        firstChunkMs=none  thoughtPartsBeforeAnswer=0
[B5 stage 2] 17:14:40.813 gemma-4-31b-it        firstChunkMs=none  thoughtPartsBeforeAnswer=0
[B5 stage 2] 17:14:43.043 gemma-4-31b-it        firstChunkMs=none  thoughtPartsBeforeAnswer=0
[B5 stage 2] 17:16:08.008 gemma-4-31b-it        firstChunkMs=28148 thoughtPartsBeforeAnswer=1
```

**Every `stream idle` line** (one, gemma stage 2, run B3, in `server.err.log`):

```
2026-11-29 17:05:06.109 [gemini] stream idle 45000ms — retrying in 4661ms (attempt 3/3)
```

That run ended with `name: 'GeminiStreamIdleError'`, `message: 'Gemini gemma-4-31b-it stream went idle for 45000ms with no chunk.'`.

**Thinking-window `analyzer-timeout` lines: none** in either log, in any run. The same search of both logs does return the stream-idle lines above, so it was able to match.

**Upstream failures** (`server-err-excerpt.log.txt`): every `[gemini] generate failed` dump with a status was `503 UNAVAILABLE` ("This model is currently experiencing high demand"): 2 on flash-lite, 15 on gemma, none on 3.6-flash. No 429 and no quota message. Gemma's 18 attempts were 2 answered, 1 stream idle and 15 that failed with 503.

**Why gemma stage 2 was left there.** Its first section (`userTurnLength: 12236`) answered once, in B5, after 192.6 s; the three attempts on the next request (`userTurnLength: 12785`) then failed with 503. The app's estimate for the whole of stage 2 was 23 minutes (`~23m 28s`, B2), which did not fit in what was left of this run even without failures.

### 2. "Record whether the 120 s default should change; …" : PASS

**Recommendation: keep 120000 ms.**

By the run sheet's decision rule (§1):

- *Lower* needs every thinking-model `firstAnswerMs` far below 120000. The largest is **116669** (97 % of the window).
- *Raise* needs a thinking-model request that failed with `analyzer-timeout` naming the thinking window. There was **none**.
- Otherwise **keep**. Both thinking models completed both stages.

For the owner, what the maxima do and do not show:

- The window bounds each silent gap, not the total wait for the answer. The largest single gap these logs show on a thinking model is `firstChunkMs=101683` on `gemini-3.6-flash`: 85 % of the window, 18.3 s of margin. Three of its 17 requests waited more than 80 s for the first chunk (86813, 96181, 101683).
- Gaps between thought parts are not logged, so how close any later gap came is unknown.
- This is one chapter, one day, one free-tier key. A raise (at most 290000) would be a choice to buy margin; these results do not require it.
- `gemini-3.5-flash-lite` sent no thought parts and never waited more than 7.3 s.
- `gemma-4-31b-it` does not use this default. Its one 192.6 s wait for an answer stayed inside the 45 s window because thought chunks kept arriving (266 thought parts).

**Run sheet §1 equivalents** (the sheet itself is not edited):

- `gemini-3.5-flash-lite` Result: stage 1: 2 attempts, `firstChunkMs`/`firstAnswerMs` largest 5631, median 5116.5, thoughts 0. Stage 2: 19 attempts, largest 7299, median 2844, thoughts 0, one `none`. No idle or timeout line.
- `gemini-3.6-flash` Result: stage 1: 1 attempt, 42723 / 56468, thoughts 11. Stage 2: 16 attempts, `firstChunkMs` largest 101683, median 32573.5; `firstAnswerMs` largest 116669, median 52732.5; thoughts 25; no `none`, idle or timeout line.
- `gemma-4-31b-it` Result: stage 1: 6 attempts, `firstChunkMs` largest 38185, `firstAnswerMs` 81381 (one answer), thoughts 75, five `none`. Stage 2 **incomplete**: 12 attempts, `firstChunkMs` largest 28148, `firstAnswerMs` 192639 (one answer), thoughts 266, eleven `none`, one `stream idle`.
- Recommendation: **keep** (120000).

## Seen outside this row's criteria (no issue filed)

- Both completed runs ended with the chapter flagged: `Duplicated block — 29 consecutive sentences repeat earlier ones` (flash-lite) and `15 consecutive sentences` (3.6-flash).
- Run B3's Gemini stream-idle failure reached the client as "the local Ollama daemon is down, or the analyzer service returned a server error", with the remediation "Check that Ollama is running (ollama serve), or switch the analyzer to Gemini" (`B3-gemma-driver.log.txt`). The run was already on Gemini. Seen once.
- Free-tier use by this run: 17 `gemini-3.6-flash` request attempts between 05:37 and 05:57 UTC, against the app's built-in limit of 20 a day. Another 3.6-flash row before the quota resets may hit it.

## Evidence files

`stream-timing-lines.txt` (all 60 lines, tagged by run and stage), `server-excerpt.log.txt`, `server-err-excerpt.log.txt` (request text removed), `stats-output.txt`, `*-driver.log.txt` per run, `effective-config.txt`, `user-settings.json.txt`, `server-pids.txt`, and the scripts (`*.txt`).

## Cleanup

The server tree this run started (pids 54836, 48072, 45244, 41260) was stopped; port 8210 has no listener and no driver process is left. No sidecar, model, browser or emulator was started.

**Row verdict: KEEP — still owed: bullet 1, `gemma-4-31b-it` stage 2 only (never completed on 2026-11-29: 12 attempts, one answered; upstream 503 UNAVAILABLE and one 45 s stream idle)**
