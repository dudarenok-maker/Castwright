# On-box result: register row A1 (sub-items A-13, B-12, B-13)

- **Run date:** 2026-12-04 (about 15:04 to 15:33 local)
- **Lane:** `claude`
- **Hardware:** one NVIDIA GeForce RTX 4070 Laptop GPU, 8188 MiB (WDDM). The eGPU was detached. Baseline 0 MiB used (`nvidia-smi`; the only listed process was `steam.exe`); 0 MiB again at the end.
- **Versions:** commit `75b1166f` on `chore/ops-onbox-batch-3`, app 1.15.0, sidecar 1.15.0, Node 24.22.3, `Qwen/Qwen3-TTS-12Hz-0.6B-Base`, coqui-tts 0.27.5.
- **Stack:** this worktree only. Server `:8210`, sidecar `:9130`, Vite `:5303`, workspace `castwright-workspace` (`GET /api/workspace` source `env`). Plain HTTP.
- **Settings isolation:** `USER_SETTINGS_FILE` pointed at a throwaway file in the run's temp directory (`server/src/workspace/user-settings-path.ts`). The real `~/.castwright/user-settings.json` was not edited; its SHA-256 and mtime were the same before and after.
- **Test data:** fixtures F-1 and F-9 from `C:\fixtures\fs38\`; the worktree's copy of The Coalfall Commission. Only A-13, B-12 and B-13 were run.

## A-13, voice library always available — **PASS**

`"voices.library.enabled": false` was in `configOverrides` before the server first booted, and was still in the file after boot.

API:

```
GET  /api/voice-library               -> HTTP/1.1 200 OK            {"voices":[]}
POST /api/voice-library/clone-sample  -> HTTP/1.1 400 Bad Request   {"error":"No audio uploaded (use the \"audio\" field)."}
control: POST /api/voice-library-nope/clone-sample -> 404
```

UI, headless Chromium against this worktree's Vite (`a13-ui-output.txt`):

- `#/voices`, My voices tab: heading "My voices" count 1, "Clone a voice" buttons 1, the clone entry visible, and the button opens the wizard (`a13-voices.png`).
- Cast profile drawer (Hart), reached from `#/voices` in the same page session, in the row's order: "Or use a voice from My voices" shown; assigning the clone returned `200 {"updated":1,"written":["qwen","coqui"]}`, no drawer error (`a13-drawer-before-assign.png`, `a13-drawer-after-assign.png`).
- Cast profile drawer (Wren): "Save to my voices" returned `201`, a `designed` entry with `promotedFrom.characterId: "wren"` (`a13-drawer-after-save.png`).
- `#/advanced`: no match for `/voice library/i` or `/voices\.library/i` in the page text; the group list is in `a13-advanced-group-list.txt` (`a13-advanced.png`).
- The "Clone a voice" button was seen on `#/voices`. The drawer has none (count 0); this reading takes the row's call to action to be the `#/voices` one.

**Separate defect seen, filed as #5053:** on a **fresh load** straight into the Cast view the drawer shows no My voices picker and the browser makes no `/api/voice-library` request (`a13-drawer-freshload.png`). The bullet is marked PASS because it holds in the order the row gives (`#/voices`, then the drawer). No run without the override was made; from the code the lazy load does not read that key. A reader who requires the drawer to work on a direct load should treat A-13 as not met.

## B-12, `POST /qwen/clone-voice` under capacity admission on — **PASS**

`SEG_CAPACITY_ADMISSION` was absent from `server/.env` and from the server's environment (default on).

**Normal clone:** `POST /api/voice-library/clone` -> `200` after 94.0 s, `engines.qwen.status: "ready"`, `cloneCosine 0.8729`. Device: **cuda:0** (the 4070).

- `/capacity` for cuda index 0: `freeMb` 7068 before, 5096 at the last sample (`b12-capacity-during-first-clone.txt`).
- `/health`: `"resident":[{"engine":"qwen","actual_card":0}]`.
- `logs\tts.log` carries only the request line (`"POST /qwen/clone-voice HTTP/1.1" 200 OK`). The sidecar writes no reservation line there; the device line is in `logs\tts.err.log`: `15:07:29.919 [sidecar] Qwen model=Qwen/Qwen3-TTS-12Hz-0.6B-Base attn_implementation=sdpa device=cuda:0`.

**Occupied card (from inside the sidecar):** Coqui loaded with `POST /load`, then loops of long `/synthesize` requests for Qwen and Coqui (`script-synloop.ps1.txt`). The Qwen request that was admitted at 15:22:36 evicted the idle Coqui (`admission ladder (qwen): evicted step coqui on cuda:0`) and stayed in flight (`inflight_synth=1`) through the test; it had not returned when the loop was stopped. The loop asked for `qwen3-tts-1.7b`, but the log shows the 0.6B Base loading, so the occupant was "a large render", not the Coqui-plus-1.7B pair. Coqui requests were refused meanwhile (`neededMb 3584`).

- Direct sidecar clone: `HTTP 503` `{"noCapacity":true,"neededMb":3072,"deviceKey":"cuda:0"}`; no `qwen-oe-a1-busy-probe` file was written.
- Wizard Save (F-9): `POST /api/voice-library/clone` -> `503 {"error":"GPU has no capacity for voice cloning right now — free VRAM and retry."}` after 57 s. `tts.log` shows 30 sidecar `503`s for those route attempts.
- Retryable: the wizard shows `⚠ Voice clone failed (503): {...}`, Save enabled `true`, no Done button (`b12-wizard-output.txt`, `b12-wizard-after-save.png`). The message prints the raw JSON body.
- Nothing partial: `listing-b12-presave.txt` and `listing-b12-post.txt` are identical (no new entry, no new `.pt`). Against `listing-b12-pre.txt` the only addition is this attempt's own `_candidates\b8643ea2-...\`, written at ingest.
- Control: the same route cloned successfully with the card free (above).

**Optional A/B, `SEG_CAPACITY_ADMISSION=0` in `server/.env`:** the sidecar process's environment read `'0'`; a clone returned `200`, `ready`, `cloneCosine 0.9145`. `server/.env` was restored byte for byte (same SHA-256).

**Limit of this PASS (known, #4995):** memory held by **another process** does not trigger the refusal on this commit. With a separate ballast process holding 6348 MiB (`nvidia-smi` 6482 MiB used before the request), `/capacity` still read 7068 MB free. A direct `/qwen/clone-voice` was admitted and returned **200** after 96.0 s; late in it `nvidia-smi` read 7927 MiB used, 22 MiB free, while `/capacity` read 5096 MB free. That probe wrote `qwen-oe-a1-foreign-probe.pt`, which was deleted (`b12-foreign-ballast-samples.txt`, `b12-foreign-ballast-probe-headers.txt`). #4995 is closed as completed, but its fix (for example `55cf815f`) is not in this branch; it was not tested here.

## B-13, sidecar failure status is preserved — FAIL against the original 503 criterion, PASS against the corrected 502 criterion (#5052)

**Sidecar stopped:** the worktree's server and sidecar tree was killed by pid (not `npm run stop`) and the server restarted with `autoStartSidecar: false` (`[sidecar] auto-start disabled`). Nothing listened on `:9130`. The candidate had been ingested in the wizard beforehand.

- **Status: FAIL.** Wizard Save and curl both got `502` `{"error":"TTS sidecar (http://127.0.0.1:9130) is unreachable — fetch failed."}`. The row requires **503** (`b13-wizard-output.txt`, `b13-clone-dead-sidecar-response.txt`).
- Wizard shows a failure, Save enabled, no Done button: holds (`b13-wizard-after-save.png`).
- Nothing persisted: holds. `listing-b13-pre-save.txt`, `listing-b13-post-save.txt` and `listing-b13-post-curl.txt` are identical.
- `_candidates\c0b8f6a3-...\` survives with `candidate.json` and `master.wav`: holds. It was later retried successfully (the admission-0 clone above).

**Sidecar restarted** (this was the admission-0 stack):

- Direct `POST :9130/qwen/clone-voice`, `X-Voice-Id: qwen-probe`, no `X-Sample-Rate`: **400** `{"detail":"X-Sample-Rate header (>0) is required."}`: holds.
- Sidecar 4xx through the real route: a copy of the candidate with a whitespace-only `transcript` got a sidecar `400` (`tts.log`) and the browser-facing route answered **502** `{"error":"X-Ref-Text header (base64 transcript) is required."}`; no new files (`b13-route-sidecar-4xx.txt`): holds.

The 502 for an unreachable sidecar is deliberate in the code and pinned by a unit test (`server/src/routes/sidecar-error-status.ts`; `voice-library.test.ts`, "clamps a sidecar status-0 (unreachable) to 502"). The earlier wave-12 run (#2927) saw the same and read the run sheet as stale. #5052 asks for the decision: change the code, or change the row.

**Resolution (2026-12-05).** The owner decided to keep 502 and fix the criterion (#5052), so B-13 reads PASS against the corrected criterion. The observations above are unchanged.

## Where this differs from the brief or the register

- The register's **Setup** names the dual-GPU box and `https://localhost:8443`; this run had one card and plain HTTP on `:8210`. None of the three bullets needs the second card.
- The register says these three were "Never attempted"; #2927 records an earlier attempt of them.

## Cleanup

The three throwaway library entries (two clones, one promoted voice) were deleted with `DELETE ...?confirm=1` (`200`), the leftover candidates removed, `cast.json` restored from backup and the run's new `listen-stats.json` removed, `server/.env` restored. All processes started by this run were stopped; ports 8210, 9130 and 5303 had no listener; `ollama ps` empty; `nvidia-smi` 0 MiB used.

Also noticed, not filed: at server boot with a candidate on disk, `autolinkCloneCopies` logs `skipping unparseable manifest in "_candidates"` (ENOENT for `_candidates\voice.json`).

**Row verdict: KEEP — still owed: B-03, B-05, B-11, C-05, C-13, C-15, D-02, E-06; also owed, not counted in those 8: C-20 (designed-voice half), and the post-32 checks (preparing-voice phase, cloned voice rendering on XTTS end to end, revoke-then-render on Coqui, VRAM partitioning on a mixed chapter, the `voice_language_mismatch` advisory on the real stream, preview on the ready engine)**
