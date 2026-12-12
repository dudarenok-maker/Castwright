# On-box run 2026-12-11 — the 2-card boot

Box: RTX 4070 Laptop 8 GB (`cuda:0`, display card) + RTX 5070 Ti 16 GB (`cuda:1`, eGPU over OcuLink), Windows (WDDM). torch numbering matches `nvidia-smi` on this boot. Build: `main` @ `2f696284`. Run by Claude (Opus 5.5) for the repo owner. Sidecar run standalone (`uvicorn main:app --port 9100`) from the primary checkout's venv, with a scratch `QWEN_VOICES_DIR` holding a copy of one real designed voice (`qwen--XC0g9qdN8ifgfwQFGrj5`), so the real workspace was not touched.

## Harness note: on this box torch cannot see another process's VRAM

Both cards, not only the display card: with a separate process holding 6.9 GB on `cuda:0`, the sidecar's `/capacity` still read `freeMb` 7066 (NVML `driverFreeMb` 784; the filler's own `mem_get_info` read 136 free). With 6 GB held on `cuda:1` by another process, `freeMb` 13035 against `driverFreeMb` 7544. So the rows' "hold VRAM with a throwaway process" step cannot tighten admission here. Every tightening below was done **inside** the sidecar process instead: a test-only `sitecustomize.py` on `PYTHONPATH` (not repo code) that holds a set number of MB per card, read from a control file. It moves `freeMb` exactly as a resident model would (`cuda:0` 7409 → 48 with 7000 MB held).

## A131 — a GPU Whisper or Qwen on the second card is fit-checked and evicted against that card · **all three checks PASS**

1. **`/health` shows the card.** `ASR_DEVICE=cuda:1`, one `POST /transcribe`: `gpus[idx 1].resident` = `[{engine: asr, actual_card: 1}]`, `idx 0` empty, nothing under `idx: -1`. `QWEN_DEVICE=cuda:1`, one Qwen `/synthesize` (0.6B Base): log `Loading Qwen Base model=Qwen/Qwen3-TTS-12Hz-0.6B-Base on cuda:1`; `idx 1` resident = `qwen` + `asr`, both `actual_card: 1`.
2. **A warm request is checked against `cuda:1`.**
   - Qwen: Qwen 0.6B and resident on `cuda:1`; Coqui XTTS (fp32, `COQUI_DEVICE=cuda:0`), ECAPA (`SPK_DEVICE=cuda:0`) and Whisper large-v3 (`ASR_DEVICE=cuda:0`) loaded onto `cuda:0`, leaving `free_mb` 3171 there (headroom ≈ 2762 MB after the 409 MB cushion, under the 3072 MB warm-synth need). Warm Qwen `/synthesize`: **200** in 16.2 s; afterwards Coqui, Whisper and ECAPA still resident on `cuda:0` (`model_loaded`, `asr_loaded`, `spk_loaded` all `true`), no unload/evict line in the sidecar log.
   - Whisper: Whisper base resident on `cuda:1`; `cuda:0` held to `freeMb` 48 by the in-process filler. Warm `/transcribe`: **200**, no `noCapacity`, nothing unloaded, Whisper still `idx 1`.
3. **A pinned cold 1.7B loads on the pinned card.** `QWEN_DEVICE=cuda:1`, 0.6B resident on `cuda:1`, both cards roomy. `POST /load {"engine":"qwen","model":"1.7b"}` → 200 in 13.9 s; log `Loading Qwen 1.7B-Base model=Qwen/Qwen3-TTS-12Hz-1.7B-Base on cuda:1`; `/health` `qwen_base17_loaded: true`, `qwen` under `idx: 1` (`cuda:1` free 13813 → 9958).

Side observation (not this row): a warm 0.6B Qwen `/synthesize` of a ~330-character paragraph took 77.8 s on the 5070 Ti.

## A129 — the admission ladder frees the op's own card, not the roomiest one · **all three bullets PASS**

N = `cuda:0` (8 GB, the op's card), `<other>` = `cuda:1` (16 GB). Every launch: `ASR_IDLE_TTL=3600`, `SPK_IDLE_TTL=3600`, `COQUI_IDLE_TTL=3600`, `SPK_DEVICE=cuda:0`, `ASR_DEVICE=cuda:1`, Whisper `base`, Coqui `COQUI_HALF=1`. Cards tightened with the in-process filler (see the harness note). No `(watchdog)` line appeared in any of the three logs. Coqui op = one Coqui `/synthesize` (stock speaker); `neededMb` 3584 every time.

1. **Resident, unpinned (residency, not the pin).** No `COQUI_DEVICE`. Held 10.5 GB on `cuda:1` (`/capacity` `cuda:0`=7068, `cuda:1`=4481), loaded Whisper there, then Coqui: Coqui landed on `cuda:0` (`/health` `idx0: [coqui]`, `idx1: [asr]`). Released the filler, loaded ECAPA on `cuda:0` (`idx0: [coqui, spk]`). Tightened: `cuda:0`=1542, `cuda:1`=1999. Coqui op at 07:39:27 → 503 `{"noCapacity":true,"neededMb":3584,"deviceKey":"cuda:0",...}`. Log: `07:39:27.680 ECAPA speaker model unloaded.` then `07:39:27.681 admission ladder (coqui): evicted step spk on cuda:0`. After: `cuda:0`=1624 (+82), `cuda:1`=1999 (unchanged), Whisper still resident on `cuda:1`, no `evicted step asr` line. The resident-only branch IS exercised (Coqui was unpinned).
2. **Pinned, not yet loaded.** `COQUI_DEVICE=cuda:0`, Coqui not loaded; ECAPA on `cuda:0`, Whisper on `cuda:1`. Tightened: `cuda:0`=1624, `cuda:1`=1943. Coqui op at 07:40:17 → 503 `deviceKey: cuda:0`, `pinBlocked: false`, `roomDeviceKey: null` (no card had room). Log: `07:40:17.964 ECAPA speaker model unloaded.` / `07:40:17.964 admission ladder (coqui): evicted step spk on cuda:0`. After: `cuda:0`=1708, `cuda:1`=1943 unchanged, Whisper resident.
3. **Control, no constraint.** No pin, Coqui unloaded; ECAPA `cuda:0`, Whisper `cuda:1`. Tightened: `cuda:0`=1624, `cuda:1`=1943 (`<other>` roomier by 319). Coqui op at 07:41:06 → 503 `deviceKey: cuda:1`. Log: `07:41:06.561 Whisper ASR model unloaded.` / `07:41:06.562 admission ladder (coqui): evicted step asr on cuda:1`. After: `cuda:1`=2081 (+138), `cuda:0`=1624 unchanged, ECAPA still resident on `cuda:0`.

## A139 — the refusal names both cards (sidecar half)

`COQUI_DEVICE=cuda:0`, Coqui not loaded, `cuda:0` held to `freeMb` 1248, `cuda:1` 15037. Coqui `/synthesize` → 503 `{"noCapacity":true,"neededMb":3584,"deviceKey":"cuda:0","foreignOnly":false,"foreignMb":0,"pinBlocked":true,"roomDeviceKey":"cuda:1"}`. The sidecar names both cards; the user-facing sentence the server builds from it is recorded under the render below.

Pin format note: the UUID form is torch's UUID without the `GPU-` prefix (`cuda-uuid:73e7270e-…`, as `/health` `gpus[].uuid` and the server's device list give it). Passing `nvidia-smi`'s `GPU-73e7…` form logs `uuid_unresolved — falling back to auto` once and places by best fit; that is input error on the run, not a defect.

## E107 — guard-worktree-write's transcript signal, a real `fix-agent` dispatch end to end · **all three bullets PASS**

2026-12-11, Claude (Opus 5.5) from the primary checkout's session. A `fix-agent` was dispatched at a pre-existing worktree that is not the dispatching session's checkout (`C:\Claude\Projects\wt-a139-pre`, a detached worktree at `65518abd`). Logging: an edit to `.claude/agents/fix-agent.md`'s hooks did not take effect mid-session (the agent's hooks are loaded at session start; the guard was still `[command hook 3]` and the extra logger never ran), so for one dispatch `scripts/hooks/guard-worktree-write.mjs` was temporarily replaced by a wrapper that appended the payload to a scratch log (stat-ing the subagent transcript inside the hook) and then ran the unchanged real guard with the same stdin, stdout, stderr and exit code. The original file was restored straight after (`git status` clean for it).

- **Payload, verbatim:** keys `session_id, transcript_path, cwd, scratchpad_dir, prompt_id, permission_mode, agent_id, agent_type, effort, hook_event_name, tool_name, tool_input, tool_use_id`; `agent_type: fix-agent`; `agent_id: a40c8a432698e28d8`; `transcript_path: C:\Users\<you>\.claude\projects\c--Claude-Projects-Audiobook-Generator\5706fc3b-99b7-422a-b38b-389a4f083be3.jsonl` (the dispatching session's transcript); `cwd: c:\Claude\Projects\Audiobook-Generator` (the primary checkout, NOT the assigned worktree — the #3263 shape).
- **The subagent transcript exists at hook time and holds the brief:** `…\5706fc3b-…\subagents\agent-a40c8a432698e28d8.jsonl` stat-ed from inside the hook on the first guarded call (21:05:11.582Z): present, 687,653 bytes, contains the assigned worktree path.
- **Allow and deny in the same dispatch:** `Write C:\Claude\Projects\wt-a139-pre\onbox-e107-allow.txt` → allowed ("File created successfully"); `Write C:\Claude\Projects\Audiobook-Generator\onbox-e107-deny.txt` → denied: `guard-worktree-write: Write target "C:\Claude\Projects\Audiobook-Generator\onbox-e107-deny.txt" is outside the assigned worktree "C:\Claude\Projects\wt-a139-pre". This denial is TERMINAL: STOP NOW. …`. The agent stopped and reported (no retry). The deny file does not exist. With `cwd` naming the primary checkout, the allow proves the transcript signal resolved the assigned root, and the deny proves it did not resolve to the dispatcher's checkout.

## A110 — cold large-v3 ASR admission seed (2026-12-11, Claude Opus, main @ 2f696284) — PASS

Sidecar standalone on :9100, `CUDA_VISIBLE_DEVICES=0` (RTX 4070 8 GB only), `ASR_MODEL=large-v3`, `ASR_DEVICE=cuda`, `ASR_COMPUTE_TYPE=int8_float16`, no Whisper resident. The card was squeezed with the in-process filler. The 12-04 FAIL used an outside-process filler, which this sidecar's torch `freeMb` cannot see on WDDM (see the harness note above). Request: `POST /transcribe` of `onbox-human-checkpoint-results/narrator-floor.pcm`, with no `X-Capacity-Foreign` header.

| Step | `/capacity` cuda:0 freeMb | Result |
|---|---|---|
| fill 6300 MB | 748 | **503** `{"noCapacity":true,"neededMb":2560,"deviceKey":"cuda:0","foreignOnly":false,"foreignMb":0,"pinBlocked":false,"roomDeviceKey":null}`; still nothing resident |
| fill 6450 MB | 598 | **503**, same body (`neededMb` 2560) |
| fill released (control) | 7048 | **200** in 13.6 s; log `Loading Whisper ASR model=large-v3 device=cuda:0 compute=int8_float16` → `Whisper ASR loaded`; `/health` resident `['asr']`; freeMb afterwards 5080 (~1,970 MB held by the resident model) |

The refusal is real (no silent grant) and names the 2560 MB tier seed. The roomy control shows the seed is not a false 503.

## A125 — own admission never evicts its own model (2026-12-11, Claude Opus, main @ 2f696284) — bullets 1, 2, 5 PASS; 3, 4 not run (need a chapter render)

The sidecar ran standalone on :9100 with `CUDA_VISIBLE_DEVICES=0` (single RTX 4070 8 GB), `QWEN_DEVICE=cuda:0`, and `QWEN_VOICES_DIR` pointing at a scratch copy of one designed voice (`qwen--XC0g9qdN8ifgfwQFGrj5`). The real workspace was untouched. Log: scratch `a125-sidecar.log`. A 503 is counted from the uvicorn access lines in the same log.

**Bullet 1, back-to-back mints keep the 1.7B-Base: PASS.**
- One Quality line (`/synthesize` model 1.7b) returned 200 in 24.2 s. Log: `Loading Qwen 1.7B-Base … on cuda:0` (08:56:27) → `Qwen 1.7B-Base loaded.` (08:56:37).
- Three mints in a row (`/qwen/mint-variant`, angry instruct) returned 200 in 47.0, 48.2 and 48.5 s.
- The 0.6B base loaded once during take 1 (08:57:10). There was no `1.7B-Base unloaded`, no second `1.7B-Base loaded`, no out-of-memory and **no `/qwen/mint-variant` 503**.
- freeMb after each take was 1492, 1478 and 1478.
- Peak `nvidia-smi` used during the takes: **5703 MiB**.

**Bullet 2, a tight card refuses the mint without unloading the base: PASS (refused outcome).**
- With both bases resident, the in-process filler took cuda:0 to freeMb 568. Kokoro `/load` lands on the CPU on this box (#2631), so it cannot fill the card.
- The mint was refused at once with **503** `{"noCapacity":true,"neededMb":722,"deviceKey":"cuda:0",…}`.
- Afterwards `/health` reported `qwen_base17_loaded: true`. The log has no `1.7B-Base unloaded` and no second load.
- There was no Node server, so there was no TTS notice to inspect. The sidecar issued no unload at all.

**Bullet 5, back-to-back designs keep VoiceDesign: PASS.**
- Two single `/qwen/design-voice` calls ran in a row, with no Design full cast.
- Design 1:
  - 200 in 76.5 s.
  - Log: `Qwen 1.7B-Base unloaded (evicted for admission).` and Kokoro evicted (expected, freeing for VoiceDesign).
  - `Loading Qwen VoiceDesign` once (09:00:03) → loaded (09:00:17).
  - `qwen voice design: voice=qwen-a125-d1 … load_ms=14291 design_fwd_ms=32952` at 09:01:19.103.
  - `/health` `vram_reserved_mb` between the designs: 5780.
- Design 2:
  - 200 in 35.9 s.
  - Log: `… voice=qwen-a125-d2 … load_ms=0 design_fwd_ms=16482` at 09:01:55.315.
  - That line minus the 35.9 s total puts the start at about 09:01:19.4, so the gap from design 1's end is about 0.3 s.
  - **No second `Loading Qwen VoiceDesign`**, no `VoiceDesign unloaded` between the designs, no 503, no out-of-memory.
- Peak `nvidia-smi` during the designs: **5675 MiB**.

**Bullets 3 and 4 (GPU ASR and GPU speaker check during a chapter render): not run.** They need a Node server rendering a real chapter with `SEG_ASR_ENABLED` / `qa.speaker.enabled`. The row stays for those two.

## A123 — Ctrl+C in the server's console (2026-12-11, Claude Opus, main @ 2f696284) — RUN, outcome recorded

**Setup:**
- Worktree `wt-onbox-gpu-2026-12-11` (server :8120, sidecar :9040, own workspace, scratch `USER_SETTINGS_FILE`).
- The sidecar was on CPU (`CUDA_VISIBLE_DEVICES=-1`), because another acceptance run held the GPUs. A123 needs no GPU.
- `npm run dev:server` ran in its own new console window.
- After `/api/sidecar/health` reported `status:"reachable"` and :9040 was listening, a real console Ctrl+C was delivered with `AttachConsole(<console pid>)` + `GenerateConsoleCtrlEvent(CTRL_C_EVENT, 0)`. This is the same event as a keypress, sent to the whole console group, so it is not the earlier spawned-console attempt.
- Two runs. Run 1 piped through `Tee-Object`, which the Ctrl+C also stopped. Run 2 used `cmd` file redirection.

**Run 1 observations:**
- Terminal: `2026-12-11 09:04:02.591 [server] received SIGINT`.
- `logs/tts.err.log`, 17 ms later: `INFO: Shutting down` → `2026-12-11 09:04:02.608 [sidecar] server pid=19516 exited with code 1 = 0x00000001 (taskkill, a Node child.kill() (tsx restart, concurrently -k) or process.exit(1))` → `Application shutdown complete.` → `Finished server process [19472]`.

**Run 2 observations:**
- `cmd` printed `Terminate batch job (Y/N)?`.
- `tts.err.log`: `09:05:34.042 [sidecar] server pid=35528 exited with code 1 = 0x00000001 (…)`, then a clean uvicorn shutdown.

**Both runs:**
- No sidecar left running: no listener on :9040, and the sidecar pids are gone from `tasklist`.
- `logs/server.err.log` was not created.
- No `[server] process exit` line was printed to the terminal.

**What was seen:** neither of the two outcomes the row names (exit code 0 or 0xC000013A). The third, documented outcome happened. Ctrl+C reaches the whole console group, so `tsx watch` (which `scripts/dev-server.mjs` spawns) gets it too. On Windows tsx answers by killing its server child (TerminateProcess, exit code 1) a few milliseconds after the server's own SIGINT handler starts. So the server never reaches its `process exit` line.

The diagnostic the row exists for works as designed. The sidecar read the real exit code, named it with the right meaning (`a Node child.kill() (tsx restart…)`), and exited cleanly with nothing orphaned. Under `npm run dev:server` a Ctrl+C will always read as code 1, never 0. A code-0 `process exit` line needs a launcher whose parent does not kill the server (`npm start` hides its console, so it cannot be Ctrl+C'd). Console captures: scratch `a123-console.txt` / `a123-console2.keep.txt`.

## A130 — a mint is admitted beside its own resident 0.6B base (2026-12-11, Claude Opus) — bullet 1 PASS; bullets 2–4 not run

**Setup:** a single card (`CUDA_VISIBLE_DEVICES=0`, `QWEN_DEVICE=cuda:0`, RTX 4070 8 GB), sidecar on :9100, and `QWEN_VOICES_DIR` set to a scratch copy of one designed voice (`qwen--XC0g9qdN8ifgfwQFGrj5`). Each build rendered one Quality line (1.7B-Base resident), then minted take 1, which loaded the 0.6B base. Take 2 was then minted with both bases resident. Logs: scratch `a130-fix1-sidecar.log` and `a130-pre1-sidecar.log`.

**Fixed build (main @ 2f696284):**
- 1.7B-Base loaded at 08:07:09; 0.6B base loaded at 08:08:27 during take 1, which returned 200.
- Take 2 returned 200 (08:15:53) at `/capacity` freeMb ≈ 1470.
- No eviction, no `unloaded` line, no second load of either base, no out-of-memory.
- The 1.7B mint footprint `sample_count` stayed 0–1, so the seed, not a learned peak, decided admission.

**Pre-fix control (d0e1ccff, the parent of #4237's merge), same sequence:**
- Take 1 returned 200 (08:17:50).
- Take 2 returned **503** `{"noCapacity":true,"neededMb":2466,"deviceKey":"cuda:0"}` at freeMb ≈ 1488.
- The control reproduces the residual #4237 fixed, at the same free figure where the fixed build admits.

**Corroborated by A125 bullet 1 (above):** on the fixed build, takes 2 and 3 were each admitted beside both resident bases at freeMb 1492 and 1478, with no 503.

**Not run:**
- **Bullets 2–4:** mint with the 1.7B freed and the 0.6B resident; a full card refusing with 503 and no OOM; design with VoiceDesign cold beside the 0.6B.
- **Fixed-build "fix2" sequence:** aborted. Its first mint spent more than 30 minutes in the 1.7B instruct decode, at 11% GPU utilisation, while the box's CPU was saturated by an Android emulator, with VRAM creeping up toward the 2048-token cap. That is a contention artefact, not an admission result; the same mints ran in about 48 s once the CPU was freed (A125). The tight-card refusal shape is separately shown by A125 bullet 2 (503 `neededMb` 722 at freeMb 568, both bases kept).
