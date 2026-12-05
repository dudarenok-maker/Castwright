## Group A — snapshot of real rows (#3398 mirror tests)

### A105 · Qwen base17 eviction guard and _DEVICE_LEDGER serialization ([#2752](https://github.com/dudarenok-maker/Castwright/issues/2752), PR [#2790](https://github.com/dudarenok-maker/Castwright/pull/2790)) · **single 8 GB GPU card, Qwen VoiceDesign 1.7B resident, real sidecar with base17 weights**

PR #2790 and the widening in #2809 / PR [#2810](https://github.com/dudarenok-maker/Castwright/pull/2810) make `design_voice()` and Kokoro exclude each other across a VoiceDesign GPU forward (the `_VD_KOKORO` arbiter, which refcounts its holders). Unit tests cannot prove VRAM co-residency or eviction ordering against the real model weights and sidecar lifecycle.

**Owed:** One observation, held on an owner decision: a VoiceDesign forward and a Kokoro synth never co-reside on the card.

- With Kokoro resident on the same card, start a design forward and fire a raw Kokoro `/synthesize` request during it. Sample `nvidia-smi` or the sidecar's own device log across the forward. Confirm the card never shows the Kokoro model and the VoiceDesign 1.7B resident at the same time, and that the Kokoro synth starts only after the design forward has completed and the arbiter has cleared. Run 2026-12-04: the ordering was observed and the two were never resident together during the forward, but both were resident after the arbiter cleared (VoiceDesign stays loaded for its 120 s idle TTL). **Owner decision owed:** if co-residency after the forward is acceptable, reword this to "during a VoiceDesign forward" and it has passed; if not, it is a defect to file.

**Proven so far:** The widened eviction guard (a design waits for an in-flight base17 load, no OOM) and the failed-base17-eviction check (the next design and mint still run, no lock leak) were confirmed on real hardware on 2026-09-06 to 2026-09-08. Under the owner decision merged in PR #3402 (2026-09-25), the Stop-button and Kokoro-pause checks are also no longer owed: `/unload` mid-load returned 200 in 14.4 ms but hit the no-op case, so the ~3.4 GB-freed observation was never seen. Kokoro pausing for a same-card design forward was confirmed on hardware, and Kokoro not pausing for a base17-eviction-only wait was closed by mocked-torch unit tests only. Evidence: `onbox-mechanical-batch2-results/step-2-qwen-lifecycle.md`. On 2026-12-04 the two-overlapping-designs check passed with `SEG_CAPACITY_ADMISSION=0` (Kokoro stayed blocked past the first design's release and the card never showed both across either forward); with admission on, this 8 GB card did not let two designs overlap (`onbox-batch-3-results/A105/`).

**Setup:** The 2026-09-08 run of the co-residency check failed: a raw Kokoro `/synthesize` completed in 44.11 s while two designs were still in flight. Filed as [#3086](https://github.com/dudarenok-maker/Castwright/issues/3086) (closed 2026-09-11 after a fix chain, PR #3142 and others, which fixed `/load` rather than the observed `/synthesize` path). No on-box pass exists since. Whether the failure was a two-design refcount violation or a single-design one is unconfirmed; a single-design violation is the likelier reading. Needs a single 8 GB card (on a two-card box, pin `KOKORO_DEVICE`, `QWEN_DEVICE` and `COQUI_DEVICE` to the same card, launching the sidecar in the same shell invocation as the env vars), Qwen base17 weights in `server/tts-sidecar/voices/qwen/base17/`, the VoiceDesign 1.7B model, and Kokoro resident. Time a run from the sidecar's own log lines or from `nvidia-smi`, never from HTTP completion, which lands about 23 s after the arbiter is released; the arbiter itself logs no enter or release line. The 2026-09-08 failure did not reproduce on 2026-12-04.

**Criteria:** The bullets above; no separate run sheet. Issues [#2752](https://github.com/dudarenok-maker/Castwright/issues/2752) and [#2809](https://github.com/dudarenok-maker/Castwright/issues/2809) (closed), PRs [#2790](https://github.com/dudarenok-maker/Castwright/pull/2790) and [#2810](https://github.com/dudarenok-maker/Castwright/pull/2810) (merged).

---

### A106 · X-Device-Hint lazy Coqui derive request signaling ([#3058](https://github.com/dudarenok-maker/Castwright/issues/3058), PR [#3061](https://github.com/dudarenok-maker/Castwright/pull/3061)) · **2-card boot (8 GB + 16 GB), Coqui XTTS NOT yet resident (cold-load), no `COQUI_DEVICE` pin**

Only the lazy Coqui derive (the designed-voice self-heal in `resolveDesignedVoicesForChapter`, `server/src/tts/clone-voice-resolver.ts`) sends the `X-Device-Hint` header, on its single `POST /xtts/clone-voice`. Against an already-resident Coqui, or under a `COQUI_DEVICE` pin, the hint is a documented no-op. There is no log line on the success path, and an unhinted derive can land on the 16 GB `cuda:1` anyway because `best_fit` picks the roomiest card, so inspecting VRAM in the box's normal state proves nothing. A hinted derive only wins if the hinted card's free headroom is at least 75% of the unconstrained winner's (#3097); otherwise placement falls back to unconstrained.

**Owed:** Run sheet criteria 2 to 5.

- Criterion 2, discriminating placement: with VRAM scratch-filled so `cuda:0` is momentarily the roomier card, the derive lands on `cuda:1` with the hint and on `cuda:0` with the hint suppressed, under the same scratch-filled VRAM state. Both halves must be observed; a pass on the hinted half alone is not a control. It fails if both runs land on the same card, or the derive fails or stalls in either state.
- Criterion 3, unsatisfiable hint: with `cuda:1` filled so the derive cannot fit there, the derive succeeds on `cuda:0` in its normal time, with no ~60 s stall, and the character renders in its own designed voice. A substitution still produces a green render, so listen to the chapter or inspect the rendered cast assignment rather than trusting the render's status.
- Criterion 4, operator pin: with `tts.coqui.device` (or `COQUI_DEVICE`) set to `cuda:0` and a restart, the derive lands on `cuda:0` despite the hint naming `cuda:1`.
- Criterion 5, stale device list: warm the device list on the 2-card boot, restart only the sidecar with `CUDA_VISIBLE_DEVICES=0` (Node server left running), and render again. The hint still names the removed idx-1 card; the derive still succeeds on the remaining card, with no stall and no voice substitution.

**Proven so far:** Criterion 1 (the header is emitted by a real generation-path derive) was discharged on 2026-09-20 (Castwright#3298, closed). A real `POST /api/books/:bookId/generation` on the throwaway book *A21 Clone Readiness Gate QA v2* produced `device_hint=cuda:1` and a cold Coqui load on `cuda:1`. That run did not discharge criterion 2: an unhinted control also landed on `cuda:1`, and at the time `cuda:0` free headroom (about 5.4 GB) was below the run sheet's live-computed fill target (about 6.4 GB), so the sheet's "insufficient headroom" result applies. The 75% tolerance check was never observed doing real work.

**Setup:** The 2-card boot (8 GB RTX 4070 and 16 GB RTX 5070 Ti over OcuLink; a single-card boot emits no hint), real Qwen and Coqui/XTTS weights, a real sidecar, and a book with a character on a designed Coqui voice whose `.pt` artifact has been deleted. `COQUI_DEVICE` must be cleared. For criteria 2, 3 and 5, set `QWEN_DEVICE=cuda:0` temporarily in `server/.env` and restart (see the run sheet's Setup step 5). Afterwards, restore the standing pins (`COQUI_DEVICE=cuda:1`, `QWEN_DEVICE=cuda:1`) and remove the leftover `.a106bak` and `.a106c2` artifacts from the 2026-09-20 sitting. If a voice manifest is edited by hand, write it as BOM-free UTF-8: a BOM makes the voice-library read return null and the render silently falls back to stock voices.

**Criteria:** [`device-hint-placement-onbox-acceptance.md`](device-hint-placement-onbox-acceptance.md), Criteria 2 to 5. Issue [#3058](https://github.com/dudarenok-maker/Castwright/issues/3058) (closed), PR [#3061](https://github.com/dudarenok-maker/Castwright/pull/3061) (merged).

---

### E107 · guard-worktree-write's transcript signal — a real `fix-agent` dispatch end to end ([Castwright#3263](https://github.com/dudarenok-maker/Castwright/issues/3263), PR [#3358](https://github.com/dudarenok-maker/Castwright/pull/3358)) · **any dev box; no GPU needed**

`scripts/hooks/guard-worktree-write.mjs` no longer trusts the PreToolUse payload's `cwd`. It derives the subagent's own transcript from `transcript_path` plus `agent_id`, scans it for the assigned checkout root, and falls back to `cwd` only when that finds nothing. The signal is measured at 99.1% precision over 715 transcripts already on disk, but three links can only be observed during a live dispatch: the derived file exists at hook time, the brief is already in it at the first guarded tool call, and `agent_id` is populated for the roles the hook is wired to (confirmed for `fix-agent` in all four recorded payloads, unconfirmed for any other role).

**Owed:** Wire a logging hook alongside the guard (the recipe in `docs/ops/3044-hook-mechanism-findings.md`), dispatch a real `fix-agent` into a pre-existing worktree that is not the dispatching session's checkout, and capture the payload of its first guarded tool call. Then check:

- The payload's `transcript_path` and `agent_id`, recorded verbatim.
- `<transcript_path minus .jsonl>\subagents\agent-<agent_id>.jsonl` exists at that moment (stat it from the hook, not afterwards), and already contains the brief (grep it for the assigned worktree path).
- In the same dispatch, the guard allows a write inside the assigned worktree and denies a write into the dispatching session's checkout. The allow proves the signal resolved, the deny proves it did not resolve to the wrong root.

A negative result on the derived file existing at hook time, or on the brief already being in it, is not a regression, because the guard fails open to `cwd`, which is the behaviour before #3263. It would mean the 99.1% never reaches production, and the coordinator-set signal that #3263 called direction (a) would be needed instead.

**Proven so far:** For the two recorded payloads that carry a timestamp, the brief was written 3.48 s and 2.57 s before the payload, and each subagent file carried only that payload's own `agentId`. Both were one-line `claude -p` probe briefs naming no checkout path, so this does not settle a long real brief with an early first tool call.

**Setup:** Any dev box that can dispatch a subagent. About 20 minutes. The guard is still wired in `.claude/agents/fix-agent.md`. PR #3358 is merged and issue #3263 is closed.

**Criteria:** `docs/ops/3263-transcript-signal-measurement.md`, section "Which file this is about". Issue [#3263](https://github.com/dudarenok-maker/Castwright/issues/3263), PR [#3358](https://github.com/dudarenok-maker/Castwright/pull/3358).

---

