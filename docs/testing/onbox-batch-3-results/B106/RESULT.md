# B106: the background emotion re-run yields to and is aborted by real work (#3435)

- **Run date:** 2026-11-29 (box local UTC+11; log times ending `Z` are UTC)
- **Lane:** `claude` (#4932, parent #4926)
- **Commit under test:** `249f8a0641d235e3987b7235f084eceb71319c62` on `chore/ops-onbox-batch-3`, app 1.15.0
- **Hardware used:** the box's one GPU, RTX 4070 Laptop 8 GB. Local Ollama analyzer, Kokoro TTS (for (c) only).
- **Versions:** node v24.22.3, vite 8.3.8, Playwright 1.65.1, headless Chromium 159.0.8154.6, Ollama 0.40.5, `qwen3.5:4b` (ID `2a654d98e6fb`, `num_ctx` 32768, 100% GPU), `kokoro-v1`
- **Bugs filed:** none

## Setup actually used

- **GPU baseline.** At 15:50:24 the card was held by processes that were not this run's: 7887 / 8188 MiB, 0 % (a `llama-server.exe` from another session's scratch folder, pid 48592, and a TTS sidecar from worktree `wt-lmstudio-endpoint-unload`, pid 49528). Nothing of theirs was touched. I waited; at 15:55:11 it read **0 MiB, 0 %**, and only then started. A reading during the run (about 16:04, 4537 MiB) listed this run's Ollama runner and sidecar (plus Steam).
- **Books.** Two copies of the real workspace's *The Coalfall Commission* (Castwright-owned, read-only source; 2 narratable chapters, 268 sentences), in this worktree's workspace:
  - **book A** `castwright__standalones__the-coalfall-commission`, manuscript `mns_-8zHQk0f3q`, `prosodyAnnotated: false` set by hand;
  - **book B** `castwright__standalones__b106-second-book`, manuscript `mns_b106second`, watermark left unset.
  - In both copies `ttsEngine`, `overrideTtsVoices` and `ttsModelKey` were removed from `cast.json` so a render uses Kokoro. No analysis cache was copied.
- `prosodyAnnotated: false` was set by hand on copy A twice: before the first open, and again before (c), after the control run had ended it `true`.
- **Settings.** A scratch `USER_SETTINGS_FILE` (local analyzer, `qwen3.5:4b`, `allowCloudFallback: false`, Kokoro, `autoStartSidecar: true`), so the shared user settings were not used. `PRELOAD_QWEN=0`, `PRELOAD_COQUI=0`, `PYTHONDONTWRITEBYTECODE=1`.
- **Processes** (`processes-started.txt`): `node scripts\dev-server.mjs` in `server\` (pid 63832, server 58488, port 8210); sidecar 63796 / 33156 / 55068 (port 9130); Vite 44868, restarted as 53488 (port 5303) with a scratch config outside the repo (no auto-open, watcher ignoring `server/**`, the workspace and logs) after the first page load stayed on "Checking your setup…"; logging proxy 57084 (port 11555); headless Chromium driver 41240. `server\tts-sidecar\.venv` and `voices` were junctioned from the primary checkout.
- **Instrument.** The server's log has no per-request prosody line, so `OLLAMA_URL` pointed at a pass-through logging proxy in front of the normal Ollama daemon. It logs each request (with manuscript id, task and chapter) and whether it completed or was closed by the caller (`analyzer-proxy.log.txt`). Ollama's own log corroborates it (`ollama-server-excerpt.log.txt`). The browser's requests carry the book id (`browser-requests.log.txt`). UI actions and reads: `ui-observations.log.txt`.
- **The pill.** During a background run the top-bar pill reads `Analysing · N%`; its popover row reads `Detecting emotions N% Chapter X of 2`.

## Controls

- **Unset watermark does not run.** Opening book B for 20 s: pill `Status`, no "Detecting emotions" text, and the proxy log held no request (`01-control-second-book.png`).
- **An uninterrupted run keeps going**, so the silences below are not a run that had simply finished. The run opened at 05:04:50 was left alone: `#7` emotion ch3, `#8` emotion ch4 (41.9 s), `#9` instruct ch3, `#10` instruct ch4 `COMPLETE` at 05:05:50.348. Pill `25%` → `50%` → `75%` → `Status`; browser `05:05:50.452Z PUT .../state {"prosodyAnnotated":true}`; `state.json` read `true` (`08-control-done.png`).

## Owed bullets

### 1. "Starts. The "Detecting emotions" pill shows and prosody requests reach the analyzer." : PASS

Book A opened from the library at 05:01:54.

```
05:01:54.998Z REQ PUT  /api/books/castwright__standalones__the-coalfall-commission/state {"slice":"state","patch":{"prosodyAnnotated":false}}
05:01:55.041Z REQ POST /api/books/castwright__standalones__the-coalfall-commission/annotate-emotion {}
05:01:55.309Z #1 REQUEST /api/chat model=qwen3.5:4b ... "manuscriptId: mns_-8zHQk0f3q task: emotion-annotation chapterId: 3"
```

Pill `Analysing · 0%`, popover row `Detecting emotions 0% Chapter 1 of 2` (`02-starts-popover.png`); `state.json` `prosodyAnnotated: false`. The analyzer processing such requests to the end is shown by the control run above.

### 2. "(a) Analysis. Mid-run, start an analysis for the book." : PASS

Book A reopened, run active; with the chapter 4 emotion response streaming (`#14`), Generate view → chapter 3 → **Re-analyse** → **Re-analyse chapter**.

```
05:09:56.408Z #14 RESPONSE-STARTED status=200
05:09:58.005Z   CLICK "Re-analyse chapter"
05:09:58.107Z REQ POST /api/manuscripts/mns_-8zHQk0f3q/analysis/chapters {"chapterIds":[3],"origin":"reanalyse"}
05:09:58.108Z FAILED POST .../the-coalfall-commission/annotate-emotion net::ERR_ABORTED
05:09:58.188Z #14 ABORTED-BY-CALLER bytes=8494 after=5459ms          <- last prosody line (183 ms after the click)
05:09:58.546Z #15 REQUEST /api/chat ... stage: 1-ch3 "Phase 0a, per-chapter cast detection"   <- next line, +0.36 s, the analysis
05:10:17.692Z #15 COMPLETE
05:10:18.006Z #16 REQUEST /api/generate (empty prompt)
```

Server: `16:09:58.378 [analysis-subset] start manuscript="mns_-8zHQk0f3q" engine=local model="qwen3.5:4b"`.

- Requests after the click: `#15` and `#16` only; **0 emotion or instruct requests**. The next prosody request is `#17` at 05:11:37.678, **99.5 s** after the abort, and only after book A was deliberately left and reopened.
- The prosody row left the popover (`16-analysis-popover.png`); the pill showed the re-analysis (`Retrying · 2%` to `37%`), then `Status`, and stayed there for 45 s with the book still open.
- `state.json` after: `prosodyAnnotated: false`.
- The re-analysis itself then ended `Re-analysis failed: Phase 0a covers 1 of 2 chapters` (`17-analysis-end.png`). See observation 2; the abort came first and does not depend on that result.

### 3. "(b) Switch book. Same, but open another book instead." : PASS

Run twice.

**First**, switched while the model was still loading:

```
05:02:02.434Z   CLICK home, then "B106 Second Book"
05:02:02.760Z FAILED POST .../the-coalfall-commission/annotate-emotion net::ERR_ABORTED
05:02:02.765Z #1 ABORTED-BY-CALLER bytes=0 after=7456ms              <- last prosody line (331 ms after the click)
05:03:54.697Z #2 REQUEST ... emotion-annotation chapterId: 3          <- next line, +111.9 s (book A reopened, bullet 5)
```

Ollama: `16:02:02.867 "client connection closed before llama-server finished loading, aborting load"`, `499 | 7.73s | POST "/api/chat"`. Pill `Status` in every 5 s sample for 90 s, 0 new requests; book A `false`, book B still unset.

**Second**, switched with the chapter 4 response streaming:

```
05:11:52.464Z #18 RESPONSE-STARTED status=200
05:11:58.723Z   CLICK home, then "B106 Second Book"
05:11:58.961Z #18 ABORTED-BY-CALLER bytes=31012 after=9977ms         <- last prosody line (238 ms after the click), and the last line in the proxy log
```

No further line: 0 new requests at the 60 s check (05:13:01.274), and none up to teardown at about 05:13:43. Pill `Analysing · 25%` before, `Status` after, popover rows empty (`19-switch2-before.png`, `20-switch2-after.png`). Book A `false`.

### 4. "(c) Generation. Same, but queue a chapter render for the book while the run is active." : PASS

`false` reset by hand, book A reopened, Generate view, chapter 3 expanded. With the chapter 4 emotion response streaming (`#12`), **Generate this chapter**:

```
05:07:21.138Z #12 RESPONSE-STARTED status=200
05:07:23.101Z   CLICK "Generate this chapter" (chapter 3)
05:07:23.187Z REQ POST /api/queue/enqueue
05:07:23.309Z REQ POST .../the-coalfall-commission/generation {"modelKey":"kokoro-v1","chapterIds":[3],...}
05:07:23.311Z FAILED POST .../the-coalfall-commission/annotate-emotion net::ERR_ABORTED
05:07:23.317Z #12 ABORTED-BY-CALLER bytes=10795 after=5696ms          <- last prosody line (216 ms after the click)
16:08:23.793 [generation] chapter 3 "Chapter One — The Knock" rendered: lines=41 ... audio=197.9s synth=48.6s    <- next unrelated line (server, local time), +60.5 s
```

- **Requests stop:** 0 new analyzer requests from the click until the check at 05:08:58, through the render and 34 s past it. Next proxy line: `#13` at 05:09:29.795, **126.5 s** later, after book A was left and reopened.
- **Pill clears:** `Analysing · 25%` → `Generating · 0%` (sample at 05:07:23.313) → `Status`; no substage row in the popover (`11-generation-after-click.png`).
- **Generate never disabled:** a 100 ms in-page poller plus a MutationObserver on `disabled`, from 05:07:07.289 (0.7 s after the run's first request) to 05:08:58.408: **1110 samples, largest gap 210 ms, 0 disabled observations** (`generate-disabled-samples.jsonl`).

  | Control | enabled | absent | disabled |
  |---|---|---|---|
  | Generate tab | 1110 | 0 | 0 |
  | Resume generation | 505 | 605 | 0 |
  | Generate this chapter (ch 3) | 159 | 951 | 0 |
  | Regenerate / Generate-chapter buttons (grouped) | 505 | 605 | 0 |

  All were enabled while the background run was active. "Absent" is after the click: the render's own UI replaces those buttons.
- **The poller can report disabled:** the same kind of poller during (a) read **Resume generation `DISABLED` in 197 of 939 samples** (05:09:58.106 to 05:10:17.830), while the user's re-analysis ran (`analysis-disabled-samples.jsonl`).
- `state.json` after: `prosodyAnnotated: false`. The render finished (`13-generation-after-90s.png`).

### 5. "Resumes. Reopen the book: the run starts again." : PASS

After the first switch, with `false` on disk and 1 request so far:

```
05:03:53.958Z   CLICK home, then "The Coalfall Commission"
05:03:54.566Z REQ POST .../the-coalfall-commission/annotate-emotion {}
05:03:54.697Z #2 REQUEST ... emotion-annotation chapterId: 3
05:04:06.105Z #2 COMPLETE bytes=7394
```

Pill `Analysing · 0%`, row `Detecting emotions 0% Chapter 1 of 2` (`04-resume-popover.png`). The run also started again on the later reopens (`#11`, `#13`, `#17`).

### 6. "Reload. Reload (or close and reopen the app) mid-run, then open the book again." : PASS

Both forms were run.

**Reload** (the URL stays on the book, so the reload itself opens it again):

```
05:04:07.793Z   page.reload()   (pill Analysing · 25%, #3 in flight, state false)
05:04:08.103Z #3 ABORTED-BY-CALLER bytes=0                              <- last line of the old run
05:04:11.102Z REQ POST .../the-coalfall-commission/annotate-emotion {}
05:04:11.274Z #4 REQUEST ... emotion-annotation chapterId: 3             <- new run, +3.2 s
```

Row after: `Detecting emotions 25% Chapter 2 of 2`; `false` (`05-reload-popover.png`).

**Close and reopen:**

```
05:04:17.131Z   page.close()    (#5 streaming)
05:04:17.214Z #5 ABORTED-BY-CALLER bytes=16213                           <- last line of the old run
                (app closed 20 s: 0 new requests, state false)
05:04:39.255Z #6 REQUEST ... chapterId: 3   (on app load at the library, see observation 1)
05:04:40.060Z #6 ABORTED-BY-CALLER
05:04:49.910Z   CLICK "The Coalfall Commission"
05:04:50.343Z #7 REQUEST ... emotion-annotation chapterId: 3             <- new run, +0.43 s after the click
```

Row after: `Detecting emotions 25% Chapter 2 of 2` (`07-closed-reopen-popover.png`). That run is the control run, which ended `true`. In `ui-observations.log.txt` the line labelled "CLOSE first request after open" quotes `#6`, because the script's wait matched the first request since the close; the request made by the click is `#7`.

## Observations outside the row's criteria

1. **A run started on app load before the book was opened.** After the close, loading the app at `#/` (library) at about 05:04:37 sent `prosodyAnnotated: false` and an `annotate-emotion` request for book A (05:04:38.4), which was aborted at 05:04:39.4 in the browser (05:04:40.060 at the proxy). The library then showed pill `Status`. Seen on the one app load tried this way; cause not established. No bullet forbids it, so no issue was filed.
2. **The re-analysis in (a) ended failed.** Server: `Cast finalisation deferred — 1 non-excluded chapter still needs Phase 0a detection (1/2 covered).` The copied book had no analysis cache in this worktree, which fits that message; not tried on a book with a cache.
3. The render in (c) logged that two character ids in the copied manuscript (`oduvan`, `coalfall`) are not in its cast and used the narrator voice. Not investigated.
4. The one `PAGEERROR` in `browser-requests.log.txt` (05:00:50) coincides with the Vite restart, before any case ran.

## Teardown

- `POST /api/sidecar/unload` → `{"status":"idle"}`; `ollama stop qwen3.5:4b`; `ollama ps` empty.
- Server, sidecar, Vite and proxy trees stopped by pid; the Chromium driver had exited. No surviving pid, no process naming this worktree or the run's scratch scripts, no headless Chromium, no listener on 8210 / 9130 / 5303 / 11555.
- `nvidia-smi` at 16:13:43: **0 MiB, 0 %**.
- Both junctions removed; primary `.venv` and `voices` present, with 0 files written in either since 15:55.
- The two copied books were deleted. Git-ignored runtime files remain in the worktree (`server\handoff\`, workspace telemetry and queue file, `logs\`).
- Logs are saved as `.log.txt` because `.gitignore` excludes `*.log`; the user-profile directory reads `%USERPROFILE%`.

**Row verdict: DISCHARGE**
