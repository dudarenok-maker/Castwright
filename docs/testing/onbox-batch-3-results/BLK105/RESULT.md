# BLK105: ops-35 ffmpeg floor against a real ffmpeg 4.4, on-box result

- **Run date:** 2026-11-29, about 14:30 to 15:08 local (UTC+11). Timestamps ending in `Z` in the logs are UTC.
- **Lane:** `claude`. Issue #4930, parent #4926. Behaviour under test: #1877, plan 269.
- **Hardware used:** this Windows dev box (OS build 10.0.26300), RTX 4070 Laptop, 8188 MiB, driver 621.01. No TTS synthesis and no analyzer call; the sidecar loaded no model (`vram_reserved=0`).
- **Versions:** app 1.15.0, node v24.22.3, vite 8.3.8, Playwright 1.65.1, headless Chromium 159.0.8154.6, Ollama 0.40.5 (`qwen3.5:4b` pulled).
- **ffmpeg:** old `4.4.1-essentials_build-www.gyan.dev` (portable); current `8.1.1-full_build-www.gyan.dev` (installed). Declared floor: 6.0.
- **Commit under test:** branch `chore/ops-onbox-batch-3` at `1194363a`, merge-base with `main` `1567fb10`.
- **Ports and pids:** server `127.0.0.1:8210` (listener pid 54636), Vite `127.0.0.1:5303`, sidecar `127.0.0.1:9130`. Trees in `pids.txt`.

## Summary

| Owed bullet | Verdict |
|---|---|
| (1) Preflight exits 1 and prints the upgrade command | **PASS** |
| (2) Setup Wizard amber card, readiness `ready: true` / ffmpeg `warn` | **PASS** |
| (3) Admin row `warn`, top-bar dot amber and stays amber | **PASS** |
| (4) Re-check without restarting the server flips back to green | **PASS** |
| (5) Pinokio `"ffmpeg>=6"` on a real conda env | **STILL OWED** |

## Setup

**Portable ffmpeg** (`ffmpeg-portable.txt`): `ffmpeg-4.4.1-essentials_build.zip` from the GyanD/codexffmpeg `4.4.1` release, zip SHA-256 `11AD81790ACE076C6B1AF628F4E4FCCA1D5ED84D000263FB7AFA62EEF1EAAF78`, extracted into a new `%TEMP%` directory outside every checkout. First line of `<dir>\ffmpeg.exe -version`:

```
ffmpeg version 4.4.1-essentials_build-www.gyan.dev Copyright (c) 2000-2021 the FFmpeg developers
```

It was put first on PATH only in the shells that launched the test script and the server. The system and user PATH were not edited. In those shells `where.exe ffmpeg` listed the portable directory first and the installed 8.1.1 second; the server's own report was `ffmpeg 4.4` (bullet 2).

**Stack.** Readiness can only be `ready: true` when the sidecar, voice and analyzer blockers are not failing, so the sidecar ran too:

- `server\tts-sidecar\.venv` and `server\tts-sidecar\voices\kokoro` were junctioned from the primary checkout (CLAUDE.md "Worktree setup"), with `PYTHONDONTWRITEBYTECODE=1`. Both junctions were removed afterwards; 0 files in the primary `.venv` were written during the run.
- Server: `node ..\scripts\dev-server.mjs` in `server\` (the server `dev` script; the root `npm run dev` has a preflight that refuses the old ffmpeg), with a scratch `USER_SETTINGS_FILE` (`{"autoStartSidecar": true}`), `PRELOAD_QWEN=0`, `PRELOAD_COQUI=0`.
- The sidecar took about 4.5 minutes to listen; about 3.5 minutes of that was the gap between its `Device probe complete` and `Pinned TTS.api import order` lines (`server-lines.txt`).

## (1) "With a real pre-floor ffmpeg (4.4) on PATH, the preflight exits 1 ..." : PASS

`npm --prefix C:\Claude\Projects\wt-onbox-batch-3 run test:server` under the scoped PATH (`b1-test-server.log.txt`; the PATH proof and npm header lines are left out here):

```
> castwright-server@1.15.0 pretest
> node ../scripts/preflight-ffmpeg.cjs

[preflight] ffmpeg 4.4 is older than Castwright supports.

Castwright is tested against ffmpeg 6.0 and newer. The audio
pipeline parses ffmpeg's loudnorm JSON output, which is a version-sensitive
contract — older builds are not verified and may mis-normalise chapter audio.

Upgrade:
  winget upgrade Gyan.FFmpeg

(Or set SKIP_FFMPEG_PREFLIGHT=1 for a single run.)

EXIT=1 elapsed=15.7s
```

No vitest output follows: it stopped in `pretest`. The host is Windows, and `winget upgrade Gyan.FFmpeg` is the Windows command. The macOS and Linux messages were not exercised.

**Control** (`b1-control.log.txt`): the same preflight on the unmodified PATH (ffmpeg 8.1.1), run as `npm --prefix ...\server run pretest`, printed nothing and gave `EXIT=0`.

## (2) "The Setup Wizard shows the amber outdated card ..." : PASS

**Readiness** (`b2-api-readiness.json`), `GET /api/setup/readiness`, HTTP 200:

```
"ready": true
"blockers.ffmpeg": {"status":"warn","cause":"ffmpeg-too-old","message":"ffmpeg 4.4 is older than Castwright supports (6.0+).", ...}
"blockers.sidecar": pass/pass   "blockers.tts": pass/pass   "blockers.analyzer": warn/pass (no backup analyzer)
```

**Wizard** (`b2-b3-ui.log.txt`, `b2-wizard-step-outdated.png`), guided mode, step 2 of 8:

```
B2 guided ... testid step-ffmpeg-outdated=1 step-ffmpeg-ready=0 step-ffmpeg-missing=0
B2 card text: ffmpeg 4.4 is older than Castwright supports (6.0+). Castwright can still assemble audiobooks with this version — ... WINDOWS winget upgrade Gyan.FFmpeg ... Re-check Prerequisites — supported versions
B2 card style: {"cls":"rounded-2xl border border-amber-200 bg-amber-50 p-4 space-y-4", ...}
B2 wizard Next enabled on ffmpeg step: true
B2 wizard advanced past the amber card to "Step 3 of 8"
```

**Re-entry summary** (`b2-setup-summary.png`), after `POST /api/setup/complete` into the scratch settings file:

```
B2 summary row data-status=warn text="Audio assembly ffmpeg 4.4 is older than Castwright supports (6.0+). Review ›" aria="Audio assembly: installed, but older than we support"
B2 summary board headline: Everything’s ready — Castwright is set up on this machine.
```

The green control for the card is under bullet 4.

## (3) "The Admin diagnostics row shows `warn` ... amber and stays amber." : PASS

`b2-b3-ui.log.txt`, `b3-api-diagnostics.json`; screenshots `b3-admin-first-load.png` (health board and dot), `b3-admin-after-reload.png`, `b3-admin-after-95s.png` (dot).

```
GET /api/diagnostics -> overall "warn"; {"id":"ffmpeg","status":"warn","detail":"both present · ffmpeg 4.4 — older than the supported 6.0+"}; every other check "ok"
B3 first load: row={"status":"warn", ...}  dot={"status":"warn", ... "bg-amber-500","label":"Admin — warnings present"}
B3 after reload: row={"status":"warn", ...}  dot={"status":"warn", ... "bg-amber-500", ...}
B3 held 96s after reload: 45 samples, distinct states = ["dot=warn,row=warn"]
```

All 11 diagnostics responses the page received in that run were `overall=warn ... notOk=[ffmpeg=warn]`, so ffmpeg was the only reason for the amber dot. The green control is under bullet 4.

## (4) "Re-check without restarting the server flips everything back to green ..." : PASS

Method: with the server running, the box's current `ffmpeg.exe` was **copied** over the portable directory's `ffmpeg.exe`. The server's PATH was unchanged. `b4-recheck.log.txt` (the clean run), `b4-api-before.json`, `b4-api-after.json`:

```
server before: listener pid=54636 started=2026-11-29T14:36:40.8386879+11:00
CONTROL (old ffmpeg still in place) clicked Re-check: ... ready=true ... ffmpeg=warn/ffmpeg-too-old ...
CONTROL wizard after Re-check: outdated=1 ready=0 missing=0
portable ffmpeg.exe after: "ffmpeg version 8.1.1-full_build-www.gyan.dev ..." sha256=09948D4C...
after swap, before click, wizard (no auto-flip expected): outdated=1 ready=0 missing=0
AFTER SWAP clicked Re-check: ... ready=true sidecar=pass/pass ffmpeg=pass/pass tts=pass/pass analyzer=warn/pass
AFTER SWAP wizard: outdated=0 ready=1 missing=0
AFTER SWAP summary row data-status=ok text="Audio assembly ffmpeg installed Review ›" aria="Audio assembly: ready"
AFTER SWAP admin row ok at +28s after swap (own 30 s poll, no reload): ... "both present · ffmpeg 8.1"
AFTER SWAP admin dot ok at +28s after swap: ... "bg-green-500","label":"Admin — all systems healthy"
page load events since before the swap: wizard=0 admin=0
after diagnostics.overall=ok ...
server after: listener pid=54636 started=2026-11-29T14:36:40.8386879+11:00
```

Same pid and start time before and after, and the server's stdout has one `listening on` line for the whole run (`server-lines.txt`). Screenshots: `b4-before-admin.png`, `b4-control-recheck-still-amber.png`, `b4-after-recheck-ready-card.png`, `b4-after-summary.png`, `b4-after-admin.png`.

What the observation covers, and what it does not:

- Re-check refreshes the wizard only. The top-bar dot and Admin row follow on their own 30 s poll; `b4-after-recheck-ready-card.png` shows the green card with the dot still amber.
- Only an in-place replacement inside a directory already on the server's PATH was tested. A package-manager upgrade, or a PATH directory added after the server started, was not. A running process does not pick up a later PATH edit, and this box's installed ffmpeg sits in a versioned directory (`...\ffmpeg-8.1.1-full_build\bin`); whether `winget upgrade` changes that path was not checked.
- Only `ffmpeg.exe` was replaced. `ffprobe.exe` stayed 4.4.1 while everything read green, because the app checks that ffprobe is present, not its version.

**Earlier attempts, kept as evidence:**

- `b4-recheck-attempt1-eperm.log.txt`: the replace failed with `EPERM` (most likely a server probe was running the old exe at that moment; no process held it a few seconds later). The script gained a 250 ms retry.
- `b4-recheck-run1.log.txt`: the ffmpeg surfaces flipped the same way (same server pid), but the Re-check response read `ready=false` (that script did not log which blocker), and a diagnostics read about 20 s later was `overall=fail` from the Ollama check: `No response from http://localhost:11434 within 2000ms`. ffmpeg was `pass` / `ok` in both. A hand-run `curl` of both routes 20 s after that (not saved to a file) read `overall: "ok"`, `ready: true`. 4.4.1 was then restored under the same running server and the whole sequence repeated as the clean run above.

## (5) "The Pinokio `"ffmpeg>=6"` constraint holds on a real conda env ..." : STILL OWED

Not attempted. Per the child brief there is no Pinokio install on this box, and installing one is out of scope. Neither the install path nor the update path was exercised.

## Notes on the run

- The register's **Setup** text calls the row blocked (no container runtime, no ffmpeg swap). A portable Windows 4.4.1 build, scoped by PATH, was enough for bullets 1 to 4. The owed bullets in the register and the brief agree.
- The first two browser attempts timed out loading the page from the worktree's Vite on a loaded box. Vite was restarted (first pid 57468) with a scratch config outside the repo that imports the worktree config and only sets `server.open: false` and ignores `server/**`, `castwright-workspace/**` and `logs/**` in the watcher. Pages then loaded in seconds. The cause of the slowness was not established.
- The repo's Vite config has `open: true`, so the first Vite start most likely opened a tab in the box's browser (Chrome held connections to port 5303). That tab was not closed by this run.
- No product defect was seen, and no bug issue was filed.
- Logs are saved as `.log.txt` because `.gitignore` excludes `*.log`. In the text evidence the user-profile directory reads `%USERPROFILE%`.

## Cleanup

`final-process-check.log.txt`: 0 of the started processes alive, 0 headless shells, 0 listeners on 8210, 5303 and 9130. The portable ffmpeg directory was deleted. The installed ffmpeg's SHA-256 is unchanged. No emulator or model was started.

**Row verdict: KEEP — still owed: bullet 5, the Pinokio `"ffmpeg>=6"` constraint on a real conda env, install and update (no Pinokio install on this box)**
