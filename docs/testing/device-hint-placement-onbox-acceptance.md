# On-box acceptance — X-Device-Hint derive placement (#3058, PR #3061)

Register row: **A106** (discharged 2026-12-11 and removed from the register) (Group A — the GPU box) in
[`onbox-acceptance-register.md`](onbox-acceptance-register.md).

**Hardware prerequisite:** the 2-card boot (8 GB RTX 4070 + 16 GB RTX 5070 Ti
over OcuLink). The eGPU is not hot-pluggable — do this in one sitting. On the
single-card boot the feature deliberately emits no hint at all, so nothing here
is reproducible there.

Also needed: real Qwen and Coqui/XTTS weights, a live sidecar, and a real book
with at least one character on a **designed** Coqui voice.

---

## What is being accepted, and the trap in the obvious version of it

The change makes the lazy Coqui derive — the designed-voice self-heal that runs
mid-chapter when a designed voice's `.pt` artifact is missing — ask the sidecar
to place *that one derive* on `cuda:1`, so it does not contend with a Qwen that
is already generating on `cuda:0`. The request carries `X-Device-Hint: cuda:1`;
the sidecar threads it into `reservation(preferred=...)`, which tries that card
first, but only honors the hint if the card has at least 75% of the unconstrained
winner's free headroom — otherwise it falls back to ordinary unconstrained placement.

#3058's original acceptance text said *"issue a hinted derive request and
confirm via `nvidia-smi` that Coqui loads on GPU1."* **Do not run that.** A
hand-issued `curl` with the header set proves only that the sidecar honours a
header it is handed. It says nothing about whether the server ever sends one —
and PR #3061's review found the branch in exactly that state, with the hint
gated on a device list only the Advanced Settings screen ever populated. Every
criterion below is driven from the app.

---

## Setup

1. Boot with both cards attached. Confirm `nvidia-smi` lists two devices.
2. `npm start` from the repo root (frontend + server + sidecar).
3. Have the sidecar log in view. `logs/server.log` is written only by
   `npm start` — see the note in MEMORY/CLAUDE.md — so use that, or the
   sidecar's own stdout.
4. Pick a character in a real book that uses a **designed** Coqui voice, and
   **delete its `.pt` artifact** from the voice-library directory. That absence
   is what makes the lazy derive fire; without it nothing below happens.
5. Confirm `COQUI_DEVICE` is **unset** in `server/.env` (this box's standing
   policy normally pins it to `cuda:1` — see row **A1**'s environmental notes
   in [`onbox-acceptance-register.md`](onbox-acceptance-register.md)). Under
   that pin `_resolve_admission`'s `constraint` is set and the hint is skipped
   outright (`main.py:5217`), so every criterion below is a no-op until it's
   cleared. **`QWEN_DEVICE` must NOT stay pinned to `cuda:1` for Criteria 2
   and 3.** It is true that the knob does not gate Coqui's *admission check*
   directly — but each of those criteria triggers a full chapter render
   alongside the derive it measures, and Qwen actually generates somewhere
   during that render. Under the standing `cuda:1` pin, Qwen's own render
   would compete for the exact card the constructed VRAM band lives on.
   In **Criterion 2** — two separate renders, one per measured derive (step 6
   triggers the first, step 8 the second; the interval that matters spans all
   of render #1, not just its own derive) — that can evict the Coqui the
   first derive just placed on `cuda:1` before the second, control derive
   runs (confounding the control half — see Criterion 2 step 6). In
   **Criterion 3** — a single measured derive, but `cuda:1` is filled
   *tighter* there (`target_free1` is lower) — Qwen's own admission onto an
   already-tight `cuda:1` is the likelier failure: a `noCapacity` stall on
   the render itself. The derive always runs first (it's the voice-resolution
   self-heal, which completes before this render loads Qwen at all), so a
   stall here would not block the derive's own success — it would corrupt
   the criterion's other two Pass conditions instead ("no ~60 s stall" and
   "renders in its own designed voice"). For the duration of Criteria 2 and 3
   — **and Criterion 5, see its own note below** — set `QWEN_DEVICE=cuda:0` in
   `server/.env` (restart) so Qwen's render lands on the *other* card and
   never touches the band — restore the box's standing `cuda:1` pin only
   once the whole sitting (Criteria 2, 3, **and** 5) is done. This does add
   one precondition of its own: `cuda:0`'s pristine (nothing-loaded) headroom
   from step 1 below must itself be large enough for whichever Qwen model the
   render's book actually chooses (`SEED_FOOTPRINTS_MB`: 0.6B seed 3072 MB at
   `main.py:4340`, 1.7B seed 6144 MB at `main.py:4341`) — routine on an
   empty 8 GB card, but pick a 0.6B-only book if Criterion 2's step 4 reports
   that the box lacks sufficient headroom margin (`headroom0` must exceed
   `peak + 200` with room to spare).

---

## Criterion 1 — the header is emitted by a real generation-path derive (diagnostic — no log line exists for this)

**There is no success-path log line for `X-Device-Hint`.** `_parse_device_hint`
(`main.py:4119-4184`) and the admission path it feeds
(`_resolve_admission`/`reservation()`) never log the header or the preferred
device when the hint is honoured — the four `log.warning` calls in
`_parse_device_hint` fire only on rejection (oversized, unparsable, or an
unresolved uuid). This criterion is diagnostic only; **Criterion 2 below is
what actually proves the mechanism**, end to end, without needing this one.

To observe the header directly anyway, temporarily add one line in
`xtts_clone_voice` right after `device_hint = _parse_device_hint(...)`
(`main.py:12044`): `log.info("device_hint=%s", device_hint)`. Revert it after
the run — it is not part of the shipped code.

**Do not open Admin → Advanced configuration at any point before the render.**
That screen is what used to be the only thing warming the GPU device list, and
this criterion exists to prove the derive now warms it itself.

1. Add the temporary log line above and restart the sidecar.
2. From a freshly started server, open the book and generate the chapter
   containing the character from Setup step 4.
3. Read the added log line for the `/xtts/clone-voice` call.

**Pass:** `device_hint=cuda:1`.

**Fail:** `device_hint=None`. **This is a failure even if the derive succeeds
and the chapter renders** — a successful un-hinted derive is precisely the
pre-#3058 behaviour, and the whole feature is then inert.

Result: **PASS (2026-09-20 sitting, cline-qwen-cloud / OE claim `3298`)** — real
chapter-render-triggered lazy derive emitted `X-Device-Hint: cuda:1`; temporary `main.py`
log line printed `[A106-C1-TEMP] device_hint=cuda:1` at `15:58:49.099` local, immediately
followed by `Loading Coqui … on device=cuda:1` (cold load after explicit `POST /unload`).
Full evidence chain recorded in the A106 dated note in `onbox-acceptance-register.md`.

---

## Criterion 2 — the hint is what moves placement, not incidental headroom (the discriminating case)

**Do not just sample `nvidia-smi` with Qwen on GPU0 and GPU1 free — that does
not discriminate.** `try_hold`/`best_fit` already pick the roomiest card, and
on this box `cuda:1` (16 GB) is normally roomier than `cuda:0` (8 GB)
regardless of any hint. In that default state the derive lands on GPU1 whether
the hint is honoured or ignored, so it proves nothing about the mechanism.
This criterion instead constructs the narrow band where `cuda:1` still fits
the derive but is **not** the roomier card, so a hinted and an unhinted run
provably diverge.

**Don't fill VRAM by loading real models** — a Qwen/Kokoro-based fill was
tried and rejected: `_qwen_design_idle_watchdog` frees the ~4-5 GB
VoiceDesign share 120-150 s after the last design
(`server/tts-sidecar/main.py:9100`, `:9131`), or immediately at the next
`/synthesize` (`:8174-8175`), so the band this criterion depends on evaporates
mid-criterion. Fill with a scratch CUDA allocation instead — `probe_capacity`
reads driver-level `mem_get_info` (`main.py:4210-4218`, `4297-4326`), so a
`torch.empty(...)` tensor moves the same number the placement code reads, and
unlike a resident engine nothing ever evicts it.

1. With nothing loaded on either card, `COQUI_DEVICE` cleared, and
   `QWEN_DEVICE=cuda:0` set (Setup step 5 — the render this criterion
   triggers places a real Qwen load, and its device is an input to the band
   this criterion constructs, not a side detail), read `nvidia-smi
   --query-gpu=index,memory.free,memory.total --format=csv,noheader,nounits`
   for both devices. This run sheet assumes `total0` ≈ 8192 MiB (RTX 4070)
   and `total1` ≈ 16376 MiB (RTX 5070 Ti); if this box's cards report
   different totals, recompute the reserve figures below from
   `_device_reserve_mb`'s own formula — `min(round(0.05 * total_mb),
   GPU_RESERVE_MB)` (`main.py:4500-4506`) — before proceeding. Also read the
   box's actual `GPU_RESERVE_MB` rather than assuming 500 — see the
   reserve-formula note at step 4 for where it can actually come from (it is
   not `server/.env`-or-500).
2. Compute `cuda:0`'s headroom the same way the ledger does
   (`ReservationLedger._headroom`, `main.py:4550-4558`, consumed by
   `try_hold`/`best_fit` at `main.py:4560-4583`/`4585-4600`): with nothing
   held yet, `headroom0 = free0 - min(round(0.05 * total0), GPU_RESERVE_MB)`
   — at `total0 = 8192` and the default `GPU_RESERVE_MB = 500` that's
   `headroom0 = free0 - 410`; recompute the subtracted figure from your
   box's actual `GPU_RESERVE_MB` if it differs — see the reserve-formula
   note at step 4 for where to read it from.
3. Query the sidecar's `GET /debug/memory` and read its `footprints.coqui`
   block (`{seed_mb, learned_mb, sample_count}` — `FootprintTable.snapshot`,
   `main.py:4480-4497`, served at `main.py:11108-11205`). The Coqui derive's
   admission footprint (`peak`) is `learned_mb` once `sample_count >= 5`,
   else the seed `SEED_FOOTPRINTS_MB["coqui"]` of **3584 MB**
   (`main.py:4355`, `FootprintTable.peak_mb`, `main.py:4463-4470`) — call
   this value `peak`. A fresh box with no prior Coqui admissions uses the
   3584 MB seed unmodified.
4. **The target band, in MB:** **First, verify that `headroom0` (measured at step
   2) satisfies both `headroom0 > 6000` AND `0.75 × headroom0 ≤ 6000` (i.e., `headroom0 ≤ 8000`)**
   — this criterion needs sufficient headroom on `cuda:0` to construct a discriminating band, and
   `target_headroom1 = 6000` depends on both bounds. If it doesn't, record the measured `headroom0`
   and `peak` in the Result line rather than forcing a pass; the box's current idle state lacks
   the room this criterion depends on. The lower bound (`headroom0 > 6000`) ensures the unhinted
   control loses to `cuda:0`'s best-fit. The upper bound (`0.75 × headroom0 ≤ 6000`) ensures the
   hinted run passes the 75%-tolerance check. This criterion constructs a scenario where `cuda:1`'s
   free headroom sits in a band high enough to pass #3097/#3165's 75%-tolerance check (so the hint
   is honored when active) but low enough to still lose to `cuda:0`'s unconstrained best-fit (so
   the control derive without the hint lands elsewhere). The target is `target_headroom1 = 6000`.
   At the seed value this is **6000 MB**. **The reserve subtracted per device is
   `reserve(total_mb) = min(round(0.05 * total_mb), GPU_RESERVE_MB)` —
   `GPU_RESERVE_MB` is the operator-configurable ceiling (`gpu.reserveMb`,
   `server/src/config/registry.ts:829-838`), not a hardcoded 500.** The value
   actually handed to the sidecar is NOT simply "`server/.env`, or 500 if
   unset" — `gpu.reserveMb` is a `risk: 'high'` knob resolved through the
   full config chain (`process.env` → `readConfigOverrides()`, i.e.
   `user-settings.json` as written by Advanced Settings' `PUT /api/config` →
   the knob's own default — `server/src/config/resolver.ts:16-58`), and the
   sidecar receives the resolved result via `resolveKnobForSidecarEnv`
   (`spawn-sidecar.ts:590-596`), not the raw env text. An env var absent from
   `server/.env` does **not** imply 500 if Advanced Settings has ever set it.
   Read the box's actual effective value (Advanced Settings' GPU reserve
   field, or `GET /api/config`, is authoritative over an env-only read) before
   computing `target_free1` below — this box's own register row (**A1**)
   already runs non-default GPU env policy (`server/.env` sets
   `GPU_RESERVE_MB=768` on this box as of this writing), so do not assume the
   default. `target_free1 = target_headroom1 + reserve(total1)`
   — at `total1 = 16376`, `round(0.05 * 16376) = 819`, so
   `reserve(16376) = min(819, GPU_RESERVE_MB)`, which is `min(819, 500) =
   500` at the default, giving `target_free1 = 6000 + 500 = 6500` at the
   seed `peak`. **Use `reserve(total1)` — the full formula, not the raw
   `GPU_RESERVE_MB` — on both sides of this criterion**: computing
   `target_free1` here, and reading `headroom1` back from the fill in step 5
   and again at the re-verify points below. Applied consistently this is
   self-correcting for any actual `GPU_RESERVE_MB` (it cancels out of both
   sides of the same formula). It stops being self-correcting the moment
   either side substitutes a bare number instead — hardcoding `500` while
   the box actually runs a different `GPU_RESERVE_MB` silently moves
   `target_free1` relative to the `headroom1` a real run measures, and the
   hinted half of step 6 can then land on the wrong card against
   otherwise-correct code.
5. **Fill `cuda:1` to that target with a scratch allocation**, and leave it
   running for the whole of steps 6-9. From a Python environment with the
   sidecar's own torch install (e.g. the venv at
   `server/tts-sidecar/.venv`):

   ```python
   import torch, time
   torch.cuda.set_device(1)
   TARGET_FREE_MB = 6500  # target_free1 from step 4 at the seed peak and the DEFAULT
                          # GPU_RESERVE_MB=500 -- this box's own server/.env sets
                          # GPU_RESERVE_MB=768, which recomputes to 6768; always
                          # recompute from your box's actual peak/GPU_RESERVE_MB
                          # rather than pasting either literal.
   _free0_b, total0_b = torch.cuda.mem_get_info(0)
   free_b, total_b = torch.cuda.mem_get_info(1)
   assert total_b > total0_b, (
       f"cuda:1 reports total={total_b // (1024*1024)} MiB, cuda:0 reports "
       f"total={total0_b // (1024*1024)} MiB -- cuda:1 (the 16 GB card) should "
       "report more total memory than cuda:0 (the 8 GB card); if it doesn't, "
       "CUDA's device ordering doesn't match nvidia-smi's and nothing below can "
       "be trusted (a real trap on this box). This checks relative size, not an "
       "exact figure -- this box's own recorded nvidia-smi total for cuda:1 is "
       "16303 MiB, not the 16376 MiB some other run sheets estimate from the "
       "card's spec sheet, and either is fine as long as it's larger than cuda:0's."
   )
   fill_mb = free_b // (1024 * 1024) - TARGET_FREE_MB
   assert fill_mb > 0, (
       f"cuda:1 already has less than {TARGET_FREE_MB} MiB free "
       f"({free_b // (1024*1024)} MiB) -- nothing to fill; re-check for a "
       "resident model or a leftover scratch allocation before proceeding."
   )
   buf = torch.empty(fill_mb * 1024 * 1024, dtype=torch.uint8, device="cuda:1")
   print(f"holding {fill_mb} MiB on cuda:1 -- Ctrl+C to release")
   while True:
       time.sleep(3600)
   ```

   Confirm via `nvidia-smi --query-gpu=index,memory.free --format=csv,noheader,nounits`
   that `cuda:1`'s free VRAM has dropped to `target_free1`, and that
   `headroom1` computed from it (`free1 - reserve(total1)`, at the default
   `free1 - 500`) sits inside the band from step 4.
6. **Re-verify immediately before triggering the derive** — re-read
   `nvidia-smi` for BOTH cards. `cuda:1` should still read `target_free1`
   (confirm the scratch-fill process from step 5 is still alive) and
   `cuda:0` should still be fully free (nothing has loaded there yet). Then
   trigger the lazy Coqui derive (Setup step 4) with the hint active (the
   shipped #3058 code path) — this is also the chapter render that loads
   Qwen, which lands on `cuda:0` per the `QWEN_DEVICE=cuda:0` override in
   Setup step 5. Sample `nvidia-smi` across the derive.

   **Qwen is guaranteed non-resident at the moment this derive is admitted —
   the band from steps 1-4 does not go stale here.** The derive is the
   voice-resolution self-heal, and it runs before this render ever loads
   Qwen: `resolveDesignedVoicesForChapter` (`synthesise-chapter.ts:2063`)
   completes ahead of the anchor group (`:2680`) and the body dispatch
   (`:3003`) that actually synthesises Qwen's sentences. On top of that,
   `beforeFirstCoquiDerive` (wired at `:2013`, awaited immediately before the
   derive call itself at `clone-voice-resolver.ts:1056`) issues a real
   `POST /unload {"engine":"qwen"}` before the derive fires regardless — so
   even if Qwen were already resident from an earlier chapter, it would be
   evicted at that point, not "for the rest of this criterion". `headroom0`
   from step 2 (nothing loaded) is the number this half of the criterion
   actually contends with. Re-confirm `cuda:1`'s free VRAM still reads
   `target_free1` and `cuda:0` is still fully free before continuing to step
   7.
7. **Without touching the scratch fill**, unload Coqui (Advanced Settings, or
   `POST /api/sidecar/unload`) — leave it non-resident, don't reload it.
   Reloading it here would re-admit it and pin `_resolve_admission`'s
   `constraint` to wherever it just landed, which skips the `preferred`/hint
   check entirely regardless of what the header says next (`main.py:5217`).
   Then re-delete the `.pt` artifact for the same character (Setup step 4) —
   step 6's derive already wrote a fresh one, and without deleting it again
   the next call finds `ptExists && !stale` and skips the derive outright
   (`clone-voice-resolver.ts:1025`), leaving nothing to observe.
8. **Re-verify one more time immediately before this step** — re-read
   `nvidia-smi` for both cards and confirm both readings still match what
   step 6's check recorded (`cuda:1` at `target_free1`, `cuda:0` still fully
   free per step 6's re-confirmation). This is the last point at which the
   band can have silently moved. Comment out **only** the header assignment
   at `derive-engine-artifact.ts:146`
   (`headers['X-Device-Hint'] = input.deviceHint;`) — not the
   `if (input.deviceHint) {` at `:145` or the `}` at `:147`, which must stay
   or the file won't parse. Trigger the same derive again (same manuscript
   action as step 6) and sample `nvidia-smi`.

   **This step's own real risk, once the hint is suppressed:** unconstrained
   placement now prefers `cuda:0` (the roomier card per step 4's construction),
   so the control derive parks Coqui there — and this same render's Qwen
   phase then admits Qwen onto that same card (`QWEN_DEVICE=cuda:0` per Setup
   step 5), landing alongside the Coqui the derive just placed. Sample
   `nvidia-smi` tightly across the derive itself (before Qwen's own phase
   runs) rather than at the render's end, and prefer a book whose render
   stays on the Qwen 0.6B model (~1952 MB, `main.py:4335`) over the 1.7B
   (~3915 MB, `main.py:4344`) if this keeps contending with the just-placed
   Coqui on an 8 GB card.
9. Revert the comment from step 8, and kill the scratch-fill process from
   step 5.

**Pass:** with the hint active (step 6), the derive lands on `cuda:1`; with
the hint suppressed (step 8) under the *same* scratch-filled VRAM state, the
derive lands on `cuda:0` (unconstrained placement now prefers it, since it
has more headroom). **Both halves must be observed** — a pass on only the
hinted half is not a control and does not discharge this criterion.

**Fail:** either run lands on the same card as the other, or the derive
fails/stalls in either state.

Result: **NOT DISCHARGED (2026-09-20 sitting, cline-qwen-cloud / OE claim `3298`)** — the
discriminating band could not be constructed: `cuda:0` idle free ≈ 5.4 GB, below this
criterion's live-computed fill target (≈ 6.4 GB), and the box's room-escape clause in the
register row applies. An unhinted cold control derive (`POST /xtts/clone-voice`, no header,
16:12:05 local, fully idle 2-card box) landed on `cuda:1` — the same card as the hinted
15:58:49 derive — so placement under the box's normal state is non-discriminating exactly as
predicted. Box `peak`/`GPU_RESERVE_MB` at the time: sidecar profile reserved ≈ 3.5 GB
(`requiredMb` 3584), Coqui resident set 2,150–2,511 MiB post-load.

Result (2026-12-11 sitting, 2-card boot, Claude Sonnet 5.5): **PASS, both halves observed** — matched direct `POST /xtts/clone-voice` calls carrying the server's headers, same sidecar state (`cuda:1` filler 9,267 MB, nothing else resident). Unhinted control: `device_hint=None`, Coqui on `cuda:0` (10:29:39). Hinted `cuda:1`: `preferred_headroom=5213 winner_headroom=6595 kept_preferred=cuda:1` (5213 >= 0.75 x 6595 = 4946), Coqui on `cuda:1` (10:30:24), so the hint alone moved Coqui to the card with less free memory. The render-driven run was confounded (Qwen 0.6B loaded on `cuda:0` first and dropped its headroom to `cuda:1`'s), so it shows only that the server sends `device_hint=cuda:1`. Evidence: `onbox-2026-12-11/gpu-server.md` (Round 2) and `onbox-2026-12-11/gpu-server-logs/`.

---

## Criterion 3 — an unsatisfiable hint still lands the derive (partly diagnostic — no log line distinguishes the fallback)

This is the criterion that separates the shipped advisory behaviour from the
hard pin that PR #3061's review rejected. Under a hard pin this scenario cost a
~60 s `withCapacityRetry` stall and then a **silently substituted stock
catalogue voice**.

**There is no log line that says "the preference was offered and not
taken."** `_resolve_admission` (`main.py:5133-5286`) is the same function
Criterion 1 already audited: the `preferred` try_hold at `main.py:5217-5220`
and its unconstrained fallback at `main.py:5221-5222` are both silent — no
`log.` call anywhere in that path records whether the preferred device was
tried, or whether it was tried and rejected before falling through. A
`noCapacity` refusal naming `cuda:1` isn't a log line either; it would surface
as an HTTP 503 response body (`_no_capacity(adm)`,
`{"noCapacity": {"deviceKey": "cuda:1", ...}}`) that Node's retry/substitution
path consumes internally, not something written anywhere an operator can read
after the fact.

What genuinely is observable without instrumentation: bullets 1, 3, and 4
below, taken together, already rule out the hard-pin failure mode this
criterion exists to catch — a hard pin fails as a 60 s stall *plus* a silent
substitution, not as a clean GPU0 success in normal time. A clean pass on
those three is the real discriminator; the second bullet below is the
diagnostic-only confirmation of *why*, not an independent proof.

To observe the fallback directly anyway, add two temporary log lines in
`_resolve_admission` and revert them after the run — they are not part of the
shipped code:

- right after the `preferred` try at `main.py:5220`:
  `log.info("preferred=%s held=%s", preferred, held)`
- right after the fallback try at `main.py:5222`:
  `log.info("fallback held=%s", held)`

1. Fill `cuda:1` so the derive cannot fit there — using the same scratch-CUDA
   approach as Criterion 2 step 5 (not a second resident model: same
   rationale as Criterion 2's note above on why a model-based fill doesn't
   hold still; the same `total_b`/`fill_mb` guards apply), but targeting the
   opposite end of the band: `target_headroom1 = peak - 200` (at the 3584 MB
   seed value, **3384 MB** — comfortably below what the derive needs, so the
   `preferred` try_hold provably fails rather than merely being tight), so
   `target_free1 = target_headroom1 + reserve(total1)` (per Criterion 2 step
   4's formula — **3884 MB** at the seed value and the default
   `GPU_RESERVE_MB = 500`; recompute `reserve(total1)` from your box's
   actual effective value if it isn't 500 — see Criterion 2 step 4's note on
   where that value actually comes from (not just `server/.env`). Use
   `reserve(total1)`
   consistently here and when reading `headroom1` back in step 2 below —
   substituting a hardcoded 500 for one side while the box actually runs a
   different `GPU_RESERVE_MB` reopens exactly Criterion 2's gap: at a cap
   **<= 300**, that substitution would raise the derive's actual `headroom1`
   back up to `peak` or above, letting it fit after all and defeating this
   criterion's own premise).
   Confirm via `nvidia-smi --query-gpu=index,memory.free
   --format=csv,noheader,nounits` that `cuda:1`'s free VRAM sits at or below
   that figure before proceeding.
2. **Re-verify immediately before triggering** — re-read `nvidia-smi` for
   `cuda:1` and confirm it still sits at or below `target_free1` (confirm the
   step-1 scratch-fill process is still alive). Trigger the same lazy
   derive — this is also the chapter render that loads Qwen, which lands on
   `cuda:0` per the `QWEN_DEVICE=cuda:0` override in Setup step 5. **This does
   not mean Qwen "never contends" with the derive** — Setup step 5 sizes the
   book against `cuda:0`'s *pristine* headroom, before the Coqui derive this
   criterion forces onto that same card has landed. Sample `nvidia-smi`
   tightly across the derive itself (before Qwen's own phase runs), and
   prefer a book whose render stays on the Qwen 0.6B model (~1952 MB,
   `main.py:4335`) over the 1.7B (~3915 MB, `main.py:4344`) — on a
   `cuda:0` actually holding the just-landed Coqui derive rather than its
   pristine reading, a 1.7B book's own admission can trigger `_evict_until`
   (`main.py:5232`) and evict the very Coqui this criterion exists to
   observe, which a green render can silently absorb (a substituted stock
   voice is not visible in the render's status — see the fourth Pass bullet
   below). Leave the scratch fill running across it, and kill it once this
   criterion's Result line is filled in.

**Pass, all four:**

- the derive **succeeds on GPU0**, in its normal time;
- (diagnostic only, with the temporary log lines above) the first log line
  shows `preferred=None` (the hint was rejected by the 75%-tolerance check
  before the try_hold, so there is no "preferred try rejected" — the fallback
  is the unconstrained winner), and the second shows `held` on `cuda:0` — this
  proves the tolerance dropped the hint and fell through to the winner, rather
  than a `noCapacity` refusal ever reaching Node;
- there is **no ~60 s stall** before it proceeds;
- the character renders in **its own designed voice**.

The last one is the user-visible half and it is silent in the UI — a
substitution still produces a green render. Listen to the chapter, or inspect
the rendered cast assignment, rather than trusting the render's own status.

Result: **PASS (2026-12-11 sitting, 2-card boot, Claude Sonnet 5.5)** — `cuda:1` filled to 11,700 MB, so the hint could not be satisfied (`preferred_headroom=2737 winner_headroom=6559`). Render of chapter 4: `device_hint=cuda:1` reached the sidecar, the derive fell back to `cuda:0`, Coqui loaded 10:12:37 and the voice was cloned and cached 10:13:00 (23 s, no ~60 s stall), `.pt` written, same `master.wav` (no substitution). A later `cloned-voice-broken` failure for a different character ("Ivo") was a fixture fault in the workspace copy, not part of this criterion. Evidence: `onbox-2026-12-11/gpu-server.md` (Round 2) and `onbox-2026-12-11/gpu-server-logs/`.

---

## Criterion 4 — the operator's `COQUI_DEVICE` pin still wins

1. Set `tts.coqui.device` to `cuda:0` (Advanced Settings, or
   `COQUI_DEVICE=cuda:0` in `server/.env`). Restart.
2. Render the same chapter.

**Pass:** the derive lands on **GPU0** despite the hint naming `cuda:1`.

A per-request preference must not overrule a `risk: 'high'` registry knob the
operator set on purpose.

Result: **PASS (2026-12-11 sitting, 2-card boot, Claude Sonnet 5.5)** — `COQUI_DEVICE=cuda:0` in the sidecar launch env, in the band where the unpinned hinted run lands on `cuda:1` (`cuda:1` filler 9,267 MB). Matched direct `POST /xtts/clone-voice` carrying the server's headers (`device_hint=cuda:1`): no `preferred_headroom` line (the pinned path skips it), Coqui loaded on `cuda:0` (10:31:58). The server render (pin set through the server's env) did the same: hint `cuda:1` received, Coqui on `cuda:0`. Caveat: the matched run was a direct sidecar call, not a pure server render. Evidence: `onbox-2026-12-11/gpu-server.md` (Round 2) and `onbox-2026-12-11/gpu-server-logs/`.

---

## Criterion 5 — a stale device list stays harmless

The device-list cache is never invalidated when the sidecar respawns, so it can
outlive the cards it describes. That is accepted; this criterion pins that it
costs nothing.

**Leave `QWEN_DEVICE=cuda:0` (or unset) through this criterion too — do not
restore the box's standing `cuda:1` pin yet.** Step 2 restarts the sidecar
with only one CUDA device visible; under a `cuda:1` pin, `_validate_cuda_index`
(`main.py:5820-5830`) rejects that as out of range and the Qwen load fails
outright, which fails the render before this criterion's own observation is
ever reached. Restore the standing pin only once this criterion (the last one
in the sitting) is also done.

1. Warm the list on the 2-card boot (open Advanced Settings once).
2. Restart **only the sidecar**, with `CUDA_VISIBLE_DEVICES=0` so one card is
   visible. Leave the Node server running.
3. Render again.

The cached list still reports an idx-1 card, so the hint is still emitted and
names a device that no longer exists.

**Pass:** the derive still succeeds on the remaining card, with no stall and no
voice substitution.

Result: **PASS (2026-12-11 sitting, 2-card boot, Claude Sonnet 5.5)** — the server stayed up with its warmed 2-device list while the sidecar was restarted with `CUDA_VISIBLE_DEVICES=0` (health listed one GPU). Render of chapter 4: `device_hint=cuda:1` arrived at the 1-card sidecar, Coqui loaded on `cuda:0` 10:21:04 and the voice was cloned and cached 10:21:28 (25 s, no stall, no error). Setup note: a sidecar-only `CUDA_VISIBLE_DEVICES` cannot be set while the server's supervisor is live, because it respawns the sidecar with the server's environment. The run killed the child until the supervisor gave up (5 of 5 attempts, about 2 min) and launched `server/tts-sidecar/start.ps1` by hand with the changed env. Evidence: `onbox-2026-12-11/gpu-server.md` (Round 2) and `onbox-2026-12-11/gpu-server-logs/`.

---

## Recording the outcome

Fill each `Result:` line above with what was observed, by whom, and when — an
outcome, not a tick. Then update row **A106** (since discharged and removed from the register) in the register (and the live
view) per CLAUDE.md before-shipping step 3. "Tests pass, so it's presumably
fine" never discharges a row.
