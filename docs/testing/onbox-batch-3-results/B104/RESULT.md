# B104: a Resume on a cast-confirmed book with designed voices, on-box result

- **Run date:** 2026-11-29, about 15:17 to 15:45 local (UTC+11). Timestamps ending in `Z` are UTC.
- **Lane:** `claude`. Issue #4931, parent #4926. Behaviour under test: #3435, plan 287, "On-box acceptance owed" item 2.
- **Hardware used:** this Windows dev box (OS build 10.0.26300), RTX 4070 Laptop, 8188 MiB, driver 621.01. Local Ollama only. No TTS engine, sidecar, Gemini call, emulator or browser.
- **Versions:** app 1.15.0, node v24.22.3, Ollama 0.40.5, model `qwen3.5:4b`, digest `2a654d98e6fb` (4.7B, Q4_K_M).
- **Commit under test:** branch `chore/ops-onbox-batch-3` at `e6519533`, merge-base with `main` `1567fb10`. The branch differs from `main` only under `docs/testing/onbox-batch-3-results/`.

## Summary

| Owed bullet | Verdict |
|---|---|
| (1) After pausing a Resume part-way and resuming to the end, every designed voice field is byte-identical | **PASS** |

One thing outside the row's criterion is worth reading before the row is closed: see "Observed outside the criterion".

## Where the register and this brief or build differ

- The B104 section is one short paragraph. It has no separate Owed, Proven so far or Setup list. The single owed observation is its sentence "Take a confirmed book with at least one designed voice, note its `cast.json` voice fields ...".
- It names `designModel`, `instruct` and `baseModel` as `cast.json` fields. A text search of every `cast.json` in the real workspace found none of those keys. In this build they are in the voice manifest `voices/<engine>/<name>.json`; `cast.json` holds `ttsEngine`, `overrideTtsVoices` (the `.pt` reference by name), `voiceStyle`, `voiceUuid`, `voiceId`, `voiceState` and `ttsModelKey`. Both places were compared.

## Setup

**Route (a): a copy of a real book.** *The Coalfall Commission* (English, Castwright-owned) from the real workspace: `castConfirmed: true`, 4 chapters of which 2 are excluded, 13 characters, 12 with a voice. Their `qwen` manifests show 11 with `designModel=Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign` and 1 cloned voice (`ivo`, `designModel=null`, which also has a `coqui` slot).

`originals.mjs.txt` copied the book folder (47 files), the 69 files for the 26 voice names the cast references (`voices/qwen`, `voices/xtts`) and the cloned voice's library entry (2 files) into this worktree's `castwright-workspace`. The only line read from the primary `server/.env` was `WORKSPACE_DIR`.

**Original untouched:** `originals.before.txt` and `originals.after.txt` (SHA-256, size, mtime and path for all 118 files) are identical, 0 differing lines.

**Server:** `node ..\scripts\dev-server.mjs` in `server\`, `127.0.0.1:8210`, scratch `USER_SETTINGS_FILE` (`analysisEngine: local`, `defaultAnalysisModel: qwen3.5:4b`, `autoStartSidecar: false`; the file as the server left it is `user-settings.json.txt`). Log: `server.out.log: [server] workspace root: C:\Claude\Projects\wt-onbox-batch-3\castwright-workspace` and `[sidecar] auto-start disabled`. The analysis path needs no TTS engine, so no sidecar was started (the server logged that it could not reach port 9130) and the sidecar junctions were not made.

**Analysis cache:** the worktree had none for this book (`cache before POST: null`). The primary checkout's cache for it was read for its keys and not copied; it has no `version` key, which `analysis.ts` classifies as legacy and discards.

**Not driven:** the frontend. Resume and Pause were the HTTP routes the UI uses, `POST /api/manuscripts/mns_-8zHQk0f3q/analysis` with body `{}` and `POST .../analysis/pause` (`drive.mjs.txt`). Anything the browser writes after a result was therefore not observed.

**First attempt, discarded:** an earlier pass (15:22 to 15:27) paused the same way, but the copy had left out the XTTS voice files and the library entry. Its file check reported 2 differences, both `xtts-... not found in either voices folder` / `manifest missing`, and its 12 character comparisons were all `same`. The server was stopped, the copied data and that run's cache and handoff files were deleted, the copy was fixed and the whole sequence was run again. Everything below is from the second run. Log of the first pause: `attempt1-resume1-driver.log.txt`.

## (1) "After pausing a Resume part-way and resuming to the end ..." : PASS

### First Resume, paused part-way (`resume1-driver.log.txt`)

The date is cut from each driver line below.

```
04:30:58.446Z sse log p0: Chapter 3/4 cast done — 5 characters in 27s
04:31:58.369Z sse log p0: Chapter 4/4 cast done — 14 characters in 1m 26s
04:31:58.475Z sse log p1: Chapter 4/4 — Chapter Two — The Pour (12,062 chars, ~5m 36s) via Ollama (qwen3.5:4b)…
04:35:21.897Z sse log p1: Chapter 3/4 done — 56 sentences in 3m 23s
04:35:26.926Z cache at pause request: {... "chapters":{"3":56},"pending":[],"takesPersisted":false}
04:35:26.927Z POST /analysis/pause
04:35:26.956Z pause response 200 {"ok":true,"paused":true}
04:35:26.961Z sse error: {"kind":"error","code":"aborted","message":"Analysis aborted (paused or displaced by a new run)."}
```

Server (`server-lines.txt`, local time):

```
2026-11-29 15:30:31.769 [analysis] start manuscript="mns_-8zHQk0f3q" engine=local model="qwen3.5:4b"
2026-11-29 15:35:26.956 [analysis] aborted mns_-8zHQk0f3q (paused or displaced)
2026-11-29 15:35:26.958 [analysis] main run drained manuscript=mns_-8zHQk0f3q
```

While paused, `GET .../analysis/state` returned `"phaseId":1 ... "state":"paused"` (`state-snapshots.txt`). So the pause landed with cast detection done, chapter 3 attributed and chapter 4 still in flight.

### Second Resume, to the end (`resume2-driver.log.txt`)

```
04:35:39.018Z sse log p0: Resuming — Phase 0 already complete (17 characters cached).
04:35:39.095Z sse log p1: Resuming — 1 of 2 chapters already cached.
04:35:39.096Z sse log p1: Chapter 3/4 — Chapter One — The Knock: cached (56 sentences), skipping.
04:39:37.611Z sse log p1: Chapter 4/4 done — 187 sentences in 3m 59s
04:39:37.637Z sse log p1: Attributed 243 sentences across 4 chapters
04:39:38.091Z sse result
```

Cache afterwards: `chapters {"3":56,"4":187}, takesPersisted true, confirmReached true`. Book state: `castConfirmed=True`, `failedChapterIds: []`, `resumeRequired: false`.

### `cast.json` byte copies

| Snapshot | File | SHA-256 | Characters |
|---|---|---|---|
| before the first Resume (equal to the copied original) | `cast.before-resume.json` | `731949bb...bea` | 13 |
| paused | `cast.paused.json` | `f70e974e...d20` | 18 |
| after the second Resume (re-read 20 s later, same hash) | `cast.after.json` | `8b8221bf...ff1` | 16 |

The file was really rewritten by both runs, so an unchanged-file result is ruled out.

### Diff of the designed voices (`diff.before-after.txt`, script `diff-designed-voices.mjs.txt`)

```
designed characters in BEFORE: 12
same  narrator: 4 voice fields present, all 10 compared equal; voice=qwen-8434989a52184d08be265
same  master-oduvan: 6 voice fields present, all 10 compared equal; voice=qwen-71bc8eac778240ca9637c
same  wren: 6 voice fields present, all 10 compared equal; voice=qwen-dcf959bc701d4e90acd84
same  maerin: 6 voice fields present, all 10 compared equal; voice=qwen-c52cec715f5642f7af0c8
same  coalfall-dragon: 6 voice fields present, all 10 compared equal; voice=qwen-6f3dcb392e804d8d9c9a6
same  tam-hollis: 7 voice fields present, all 10 compared equal; voice=qwen-4334e74258ae41239764d
same  widow-casper: 6 voice fields present, all 10 compared equal; voice=qwen-f1e9c2132e3148b39d886
same  brann-weir: 4 voice fields present, all 10 compared equal; voice=qwen-646185bc06f9437db88bc
same  berrin-weir: 4 voice fields present, all 10 compared equal; voice=qwen-5fc748d516a24bf7b54a1
same  father-lessom: 4 voice fields present, all 10 compared equal; voice=qwen-1333d776ef3b4e72acaa1
same  ivo: 4 voice fields present, all 10 compared equal; voice=qwen-0abceba4-5eba-4d8f-8bdf-46bee14c931d
same  sela: 4 voice fields present, all 10 compared equal; voice=qwen-141ff105686148c4ab882
removed ids: none
voice names checked: 26, voice files compared: 69
RESULT: designed-voice diff is EMPTY
exit=0
```

- The 10 compared fields are `ttsEngine`, `overrideTtsVoices` (including every variant), `voiceStyle`, `voiceUuid`, `voiceId`, `voiceState`, `ttsModelKey`, `designModel`, `instruct`, `baseModel`; "present" counts those a character actually has.
- **Byte identity:** all three snapshots equal their own 2-space re-serialisation (`byte-form.txt`), so equal values with equal key order are equal bytes of field text.
- **Voice files:** the 69 manifest and `.pt` files hash the same before and after. The script prints each manifest's `designModel`, `baseModel`, an `instruct` hash and a `.pt` hash. No TTS engine ran, so this part had little chance to change; the `cast.json` comparison is the load-bearing one.
- **Paused snapshot:** the same diff, before against paused (`diff.before-paused.txt`), is also `designed-voice diff is EMPTY`, exit 0.

### Control: the diff can fail (`control.txt`, script `control.mjs.txt`)

Each case ran on a throwaway copy.

```
--- control A: one character appended to wren.voiceStyle: exit=1
DIFF  wren.voiceStyle: before=... after=...
--- control B: maerin.overrideTtsVoices deleted (the voice-strip class): exit=1
DIFF  maerin.overrideTtsVoices: before={"qwen":{"name":"qwen-c52cec715f5642f7af0c8",...} after=<absent>
--- control C: one byte flipped in a copy of qwen-dcf959bc701d4e90acd84.pt: exit=1
DIFF  voice file qwen/qwen-dcf959bc701d4e90acd84.pt: before=d2ea1694497c0f76 after=c6a02c6b1244347f
--- baseline before vs before: exit=0
CONTROL: the diff can fail (3/3 flagged) and passes on identical input
```

## Observed outside the criterion (not judged, no issue filed)

Every designed voice survived on its own row, but after the run some of those characters' lines belong to **new rows with no voice** (`lines.txt`; counts are sentences in `manuscript-edits.json`):

| Row | Voice | Sentences before | Sentences after |
|---|---|---|---|
| `wren` | kept | 13 | **0** |
| `wren-sparrow` ("Wren — Sparrow only to him", new) | none | 0 | 13 |
| `maerin` | kept | 6 | **0** |
| `maerin-the-reeve` (new) | none | 0 | 8 |
| `coalfall-dragon` ("Coalfall") | kept | 0 | 11 |
| `unknown-male` (new; "The dragon" folded into it, `cast-merges.json`) | none | 0 | 20 |

- After the run `cast-merge-suggestions.json` held one suggestion, `maerin-the-reeve` into `maerin`. It held none for `wren-sparrow` into `wren`, although `wren` carries the alias `Sparrow`.
- The `wren` row in `cast.after.json` still says `lines: 13` while no sentence points to it.
- The book stayed `castConfirmed: true`.
- This is one completed run of a 4B local model, which returned name variants as separate characters. The row's criterion is about the voice fields, which held, so this is not recorded as a failure of the bullet. Whether it deserves its own issue is for the owner or the verify step to decide.

## Teardown

- Server trees stopped by recorded pid (`server-pids.txt`: 54040, 50552, 41752, 65544; first attempt, `attempt1-server-pids.txt`: 64196, 7284, 43680, 52680). 0 survivors, no driver process left, no listener on 8210, 9130 or 5303.
- `ollama stop qwen3.5:4b`; `ollama ps` empty.
- `nvidia-smi`: baseline 8 MiB at 15:17 and 0 MiB just before the runs; 4406 MiB at 83 % during the first Resume; **0 MiB, 0 %** after teardown.
- **A later reading, not from this run:** at 15:43 the card showed 6711 MiB, 0 %. The holders were a `llama-server` started 15:42:08 from another session's scratch preset (port 9931) and a sidecar started 15:42:57 from the worktree `wt-lmstudio-endpoint-unload` (port 9110). Both started after this run's last model call (15:39:38). `ollama ps` was empty. They were left running.
- The copied book and voices, the `.backups` and `.telemetry` folders the server made, and this book's cache, inbox and outbox files were removed from the worktree. The `cast.json` snapshots here are the retained copies.
- No junction was created and `npm`/`husky` setup was already present.

**Row verdict: DISCHARGE**
