# E113: drifted attribution id on the real *Playing with Fire* book, on-box result

- **Run date:** 2026-11-29, about 14:10 to 14:20 local (UTC+11).
- **Lane:** `claude`. Issue #4929, parent #4926. Behaviour under test: #3440.
- **Hardware used:** this Windows dev box (OS build 10.0.26300). No GPU work: RTX 4070 Laptop, 8188 MiB, driver 621.01, read 0 MiB used during the run. No model, no TTS sidecar, no analyzer call.
- **Versions:** app 1.15.0, node v24.22.3, vite 8.3.8, Playwright 1.65.1, headless Chromium 159.0.8154.6.
- **Commit under test:** branch `chore/ops-onbox-batch-3` at `ecd521ad`, merge-base with `main` `1567fb10`.
- **Ports and pids:** server on `127.0.0.1:8210` (node 57196, listener 36364), Vite on `127.0.0.1:5303` (47604). Full trees in `pids.txt`. All stopped afterwards: 0 of the tree alive, 0 listeners on 8210, 5303 and 9130.

## Summary

| Owed bullet | Verdict |
|---|---|
| (1) Generate view: `the_torment` shows 67 lines | **PASS** |
| (2) Fix audio lists chapters 17, 19, 20, 38 and 40, Re-record enabled on each | **PASS** |

## Setup

The real book folder is `C:\AudiobookWorkspace\books\Derek Landy\Skulduggery Pleasant\Playing with Fire` (`WORKSPACE_DIR=C:\AudiobookWorkspace` in the primary checkout's `server\.env`). It was copied (`cp -rp`, 301,943,252 bytes on both sides) into this worktree's own workspace, and only the copy was served.

The original is unchanged: `original-folder-listing-before.txt` and `original-folder-listing-after.txt` (type, size, mtime, path; 301 entries each) are identical under `diff`.

Server and frontend were started detached, with a scratch user-settings file so the shared one was not used:

```
USER_SETTINGS_FILE=<scratch>\user-settings.json   ({"autoStartSidecar": false})
DISABLE_AUTOSTART_SIDECAR=1
node ..\scripts\dev-server.mjs                     (cwd server\; the `npm run dev` server script)
node node_modules\vite\bin\vite.js --strictPort    (cwd worktree root)
```

From `server-lines.txt`:

```
[server] workspace root: C:\Claude\Projects\wt-onbox-batch-3\castwright-workspace
[sidecar] auto-start disabled (user pref or DISABLE_AUTOSTART_SIDECAR=1)
```

The copy, and the `.backups` and `.telemetry` entries the server wrote, were removed from the worktree workspace after the run.

## The raw drift ("before" control, from the copy's files)

From `raw-drift.txt`:

```
manuscript-edits.json sentences=6609
cast.json rows matching /torment/i: [{"id":"the_torment","name":"Torment","storedLines":0}]
cast-id-history.supersededBy: {"lightning-dave":"lightning_dave","the-torment":"the_torment"}
raw attribution id "the-torment": total=67 perChapter={"17":17,"19":37,"20":4,"38":8,"40":1}
naive exact-match count for cast id "the_torment": 0
```

The manuscript spells the id `the-torment`; the cast row is `the_torment`. An exact-match join gives 0, and `cast.json` on disk still stores `lines: 0` for the row.

## (1) "On the real Playing with Fire book, open the Generate view. The `the_torment` cast row shows **67 lines** ..." : PASS

**State API** (`api-book-state.json`), `GET /api/books/derek-landy__skulduggery-pleasant__playing-with-fire/state`, HTTP 200:

```
"cast.characters[id=the_torment]": { "id": "the_torment", "name": "Torment", "lines": 67 }
"characterIdAliases": { "lightning-dave": "lightning_dave", "the-torment": "the_torment" }
```

**Generate view** (`real-ui.txt`). All 42 chapter rows in the view were expanded one at a time. A Torment row appeared in five of them:

```
GENERATE ch 17 ... torment-row="Torment 17 lines · 97 words Done"
GENERATE ch 19 ... torment-row="Torment 37 lines · 262 words Done"
GENERATE ch 20 ... torment-row="Torment 4 lines · 10 words Done"
GENERATE ch 38 ... torment-row="Torment 8 lines · 54 words Done"
GENERATE ch 40 ... torment-row="Torment 1 line · 2 words Done"
GENERATE chapters with a Torment row=[17,19,20,38,40] summed lines=67
```

The Generate view shows this character per chapter, with no single book-wide row; the five counts sum to 67. The single figure **67** is on the Cast view's `cast-row-the_torment` (`real-cast-row.png`) and in the API response above.

Screenshots: `real-generate-ch17.png`, `-ch19.png`, `-ch20.png`, `-ch38.png`, `-ch40.png`, `real-cast-row.png`.

## (2) "Open Fix audio for that character. It lists chapters **17, 19, 20, 38 and 40**, with Re-record enabled on each." : PASS

Opened from the character's profile drawer ("Fix Torment's audio") on the Cast view. From `real-ui.txt`:

```
MODAL (opened) text="... CHAPTERS (5/5) Clear all CH 17 · Roarhaven CH 19 · Point Blank CH 20 · The Switch CH 38 · Unfinished Business CH 40 · Giant Spider Madness Cancel Apply to 5 chapters"
MODAL Re-record mode button enabled=true
MODAL run button="Re-record 5 chapters" enabled=true
MODAL after Clear all: run button="Re-record 0 chapters" enabled=false
MODAL only "CH 17 · Roarhaven": checkbox enabled=true -> run button="Re-record 1 chapter" enabled=true
MODAL only "CH 19 · Point Blank": checkbox enabled=true -> run button="Re-record 1 chapter" enabled=true
MODAL only "CH 20 · The Switch": checkbox enabled=true -> run button="Re-record 1 chapter" enabled=true
MODAL only "CH 38 · Unfinished Business": checkbox enabled=true -> run button="Re-record 1 chapter" enabled=true
MODAL only "CH 40 · Giant Spider Madness": checkbox enabled=true -> run button="Re-record 1 chapter" enabled=true
```

The run button was never pressed, so nothing was re-recorded. Screenshot: `real-fix-audio-rerecord.png`.

The API agrees (`api-book-state.json`): `chapterCharacters` contains `the_torment` in exactly `[17, 19, 20, 38, 40]` and `the-torment` in none; each of the five has `audioModelKey: "qwen3-tts-1.7b"`, is in `completedSlugs` and is not excluded.

## Negative control: the instrument can show the broken state

In the **copy** only, `characterId` on the 67 `the-torment` sentences was rewritten to an id that resolves to no cast row (`control-edit.txt`), and the same API and browser scripts were run again (`control-api-book-state.json`, `control-ui.txt`):

```
cast row                      lines: 0          (Cast view row shows 0)
chapterCharacters             the_torment in []
MODAL ... CHAPTERS (0/0) Torment has no rendered chapters yet — generate audio first.
MODAL run button="Re-record 0 chapters" enabled=false
GENERATE chapters with a Torment row=[] summed lines=0
```

That is the symptom #3440 describes. Screenshots: `control-cast-row.png`, `control-fix-audio-rerecord.png`. The copy's file was then restored (same SHA-256 as before the edit). This control breaks the join through the data; it is not a run of the pre-fix code.

## Limits of this run

- **One response was altered in the browser.** With the voice engine off, `/api/setup/readiness` returned `ready: false` and the app redirected to the setup wizard. The browser script changed only that `ready` flag to `true`. Every book response came from the server unmodified.
- **Writes were blocked in the browser.** The script was set to abort and log any non-GET `/api` request; none was logged.
- **Analysis cache not copied.** The primary server's per-manuscript analysis cache is outside the book folder, so this server served `manuscript-edits.json` without reconciling it against a cache (6609 sentences in the file, 6609 served). Whether the primary server's cache would drop any of them was not checked.
- **Chapter 17 warning.** Its row shows "Sentences reassigned · regenerate to refresh". For all five chapters the rendered speaker ids match the live manuscript ids, including `the-torment` (`ch17-warning-check.txt`, both comparisons empty), so the speaker-map difference check does not explain it. Which other signal raises it was not investigated; it is outside this row's criteria, and no bug was filed.

No bug was filed.

**Row verdict: DISCHARGE**
