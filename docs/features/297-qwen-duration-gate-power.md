---
status: deferred
shipped: null
owner: null
---

# Qwen duration golden gate: statistical power (#2742)

> Status: deferred. **Parked by the owner on 2026-12-04; kept as a record, not executed.** Read "Parked" and "Adversarial review findings" below before anything else: Phase M as written here must not be run. The original status line follows. Design of record; this plan's own PR carries no code. Work is in two phases: **Phase M** measures on the box and fills in this plan's parameters, **Phase G** builds the gate from them. The Phase G chain is cut only after Phase M's PR has merged.
> Key files: `server/tts-sidecar/tests/golden/test_qwen_duration_golden.py`, `server/tts-sidecar/tests/golden/compare.py`, `server/tts-sidecar/tests/golden/measure_qwen_duration_spread.py`, `server/tts-sidecar/tests/golden/qwen-duration-baseline.json`, `server/tts-sidecar/run-golden-tests.ps1`, `scripts/lib/golden-bless-pytest-args.ps1`, `scripts/run-golden-audio.mjs`
> URL surface: none (opt-in test tier, `npm run test:golden-audio`)
> OpenAPI ops: none
> Issue: [#2742](https://github.com/dudarenok-maker/Castwright/issues/2742). Source measurements: PR [#2739](https://github.com/dudarenok-maker/Castwright/pull/2739) review passes 1 to 3. Related: [#5007](https://github.com/dudarenok-maker/Castwright/issues/5007) and its chain (#5038, #5039, #5040, #5041).

All `file:line` citations are against `origin/main` at `a773c610`. None of the files this plan cites under `server/tts-sidecar/tests/`, `scripts/` or `server/tts-sidecar/run-golden-tests.ps1` changed between the draft's base (`8d6cd98d`) and that commit; `main.py` did, and its citations were re-found.

## Parked (owner, 2026-12-04)

The adversarial review of this plan (the mandatory assumption-checker pass, 2026-12-04) found that Phase M as designed below cannot settle the question it exists to answer. A sound version needs three or four separate sittings, each after a person restarts the box on a later day, with the eGPU docked and the local agent lanes paused. The owner's answer was to **park #2742**. Today's gate (one draw per line against the 0.30 band) stays as it is.

Nothing below this section and the next has been redesigned. The Phase M and Phase G text is the plan as it stood before the review, kept so the next person does not start from nothing. Do not decompose it or run it as written.

What picking it up requires:

1. Redesign Phase M against every finding in the next section, then run the assumption-checker pass again before any chain is cut.
2. An owner who can give three or four sittings: a Restart of the box before each, each on a later day, the RTX 5070 Ti eGPU docked, and the local lanes (which are pinned to that card) paused for the length of each sitting.
3. Two answers the owner has already given, to carry into the redesign:
   - **The gate's voice** is the 2026-11-29 redesign of `cw_gpu_17b` (the 23,069-byte `.pt`). It is pinned by SHA-256 and kept in a dedicated folder that the measurement and the gate both read.
   - **`sigma_session` and the outcome row are set from an 80% upper confidence bound on `s`**, not from the point estimate.

## Adversarial review findings (2026-12-04), not yet designed in

Each finding is followed by the correction the review gave. None of them is applied to the text further down.

1. **The gate's own condition is measured with too few sessions.** M4 (pytest, duration module alone) gets 3 sessions, which is 2 degrees of freedom. At the historical `s` of 6.2% there is about a 34% chance of selecting outcome 2 in error (which then gives 5 to 21% false reds per run) and about an 8.5% chance of a false stop. *Correction:* at least 8 to 10 pytest-alone sessions of 3 passes each (the variance-optimal number of draws per session is about 2), and the outcome row and `sigma_session` taken from an upper bound.
2. **One `s` conflates three components.** Day or boot, process, and in-process load are all folded into one figure. Two sittings give 1 degree of freedom for the day component, so D1's options (a) and (b) are overstated. *Correction:* at least 3 to 4 sittings with at least 2 gate-condition sessions in each; M-C1 estimates nested components; `s_max` is recomputed per option.
3. **The voice path in this plan does not exist.** `C:\AudiobookWorkspace\voices\qwen\cw_gpu_17b.pt` is absent. Two different files carry the id: `server\tts-sidecar\voices\qwen-backup-2026-08-01\cw_gpu_17b.pt` (22,045 bytes) and `wt-4915-scrub-home-path\server\tts-sidecar\voices\qwen\cw_gpu_17b.pt` (23,069 bytes, 2026-11-29). `run-golden-tests.ps1` sets no `QWEN_VOICES_DIR`, so the gate reads the fallback folder (`main.py:7284-7285`). *Correction:* M-B0 picks one file by SHA-256, copies the `.pt` and `.json` to a folder the plan owns, and records both hashes; the same hash is a precondition of G7. (The owner has since named the file: see "Parked".)
4. **`QWEN_DEGEN_GUARD` differs between conditions and changes the data.** Pytest sets it to 0 through the root conftest (`server/tts-sidecar/conftest.py:24`, a `setdefault`). Script sessions run with the guard on, and the guard substitutes draws and inserts reloads that are not recorded (`main.py:9206-9236`). This plan's "Structural mismatches" section says the guard should not move ordinary draws; that is wrong. *Correction:* set `QWEN_DEGEN_GUARD=0` for every session, and have the recorder flag draws the guard would have called degenerate.
5. **Confounds in the session design.** The condition order is fixed; "sitting 1" is five separate chain children that can run days apart; the code and the venv are not frozen; the Hugging Face hub is resolved online. *Correction:* define a sitting by the recorded boot time; interleave conditions A-B-B-A; record git HEAD, the SHA-256 of `main.py`, a hash of `pip freeze`, the torch and transformers versions, the Hugging Face snapshot hash and every `QWEN_*` variable; set `HF_HUB_OFFLINE=1`; do not merge `main` into the chain branch until M-A; M-A stops on any difference in a frozen field.
6. **M3's rule is a coin flip.** `s_block >= 0.5 * s` compares an estimate on 3 degrees of freedom with one on 2, and M3 runs as a script with the guard on. *Correction:* add `GOLDEN_DURATION_RELOAD_BLOCKS` to M-C3 and run M3 under pytest-alone; report an interval on the variance ratio; choose between outcomes 3 and 4 only if D1 option (b) is chosen.
7. **M5 and M2 feed no decision.** The duration module gets its own process whatever M5 shows, and the outcome rows read only M4's `s`. *Correction:* drop M5 and M6-s4, convert the M2 sessions to pytest-alone, and run M1 under pytest.
8. **An agent cannot do "a second sitting after a reboot on a later day".** It cannot restart the box. `AGENT BLOCKED` parks the ticket in Agent Needs Input, which any comment resumes. The boot check is unsound: uptime jitter, Fast Startup, a UTC date on a UTC+10 box, and no record for the current boot. *Correction:* each later sitting is its own child, filed Parked, with the owner's action in the brief; compare `Win32_OperatingSystem.LastBootUpTime` with a 5-minute tolerance; require 12 hours elapsed.
9. **Unattended execution does not hold as written.** The local lanes are pinned to the eGPU (CUDA1) and would load a model mid-session. The hosted-lane ceiling is 90 minutes (open-engine `bin\oe-tick.ps1:101`, `:5374`). `QWEN_DEVICE=cuda:N` against `nvidia-smi`'s PCI order can renumber when the eGPU is docked. *Correction:* use the `cuda-uuid:` form (`main.py:4105-4115`); the session `.ps1` runs `Remove-Item Env:GOLDEN_BLESS` itself; at most two sessions per child; poll with the longest blocking wait.
10. **Unseeded runs do not repeat.** `torch.initial_seed()` differs between fresh processes (measured, torch 2.11.0+cu128). Strike the recollection in assumption 9 that unseeded runs with an identical call sequence may already repeat. `qwen_tts` samples through Hugging Face `generate` with `do_sample=True` and no generator of its own (`qwen_tts/inference/qwen3_tts_model.py:320`, `:325`).
11. **M-C1 is underspecified in seven places.** (i) The inputs to `s_max`: with `n_bless` as the total over sessions the limits are 4.7 / 6.9 / 7.7%, not the 4.8 / 7.0 / 7.9% this plan states. (ii) Seeded sessions and M3 blocks must be excluded, and the function needs a condition filter. (iii) Lag-1 autocorrelation must be computed on per-line standardised residuals. (iv) The 95% interval method is not named. (v) Outcome rows 1 and 5 overlap and have no precedence. (vi) D1's "M6 if the gate is seeded and M6 did not repeat exactly" contradicts itself. (vii) `s` is described as a variance.
12. **M-C2.** The provenance probes are not hermetic and need an injected probe seam. The duplicate-label refusal conflicts with M3 writing four records under one label. *Correction:* check the label once, at session start.
13. **M-C3.** The `GOLDEN_DURATION_REPEATS` default of 4 collides with `GOLDEN_DURATION_SEEDS`. *Correction:* repeats is `None` when seeds are set.
14. **#5007 chain status.** #5038 is closed, and the helpers are on `fix/sidecar-5007-instruct-golden-own-process` at `7aa9ba93`. Only G5 depends on that chain. Separately: a push from a worktree with no `.venv` runs no sidecar tests (SKIP, exit 0), so this plan's statement that every such push pays about 7 minutes holds only where the venv is present.
15. **Also.**
    - A voice redesigned under the same id between historical sessions A and B fits the old data as well as "script against pytest" does.
    - The budget sums to 3.8 to 4.0 GPU hours, not 3.5.
    - `t_reload` is `warmup_sec`, which includes a line-0 synthesis as well as the load.
    - Outcome 1 ignores `s` on the fall-through path.
    - `d_card` is confounded with sitting, and its "at most 2%" criterion almost never clears.

## Benefit / Rationale

- **User:** n/a directly. Indirectly: Qwen renders every book, and "the narration sounds rushed" (#1994's trigger) is a regression no other automated gate can see.
- **Technical:** the gate goes from catching a uniform 20% speech-rate change about 3 runs in 10 to catching it at least 4 runs in 5, inside about 8 minutes per run, at a false-red rate that is derived from recorded data instead of being session-dependent and unknown.
- **Architectural:** the baseline stops being five bare means and becomes the recorded draws plus their provenance, so the threshold is computed from the data it guards and a re-bless cannot silently change what the gate can detect.

## Decisions (owner, 2026-12-04)

Recorded on [#2742](https://github.com/dudarenok-maker/Castwright/issues/2742) ("Owner choices on the draft plan 297").

1. **The measurement goes ahead, as an on-box agent chain** of about 3.5 GPU hours (Phase M). Its results fill in this plan's parameters before the code chain (Phase G) is cut.
2. **Target and budget:** detect a 20% uniform change, with 80% power, within about 8 minutes per assert run. On the recorded card that is K = 3 passes over the five lines (463 s of synthesis plus warm-up and model load).
3. **Seeding:** if the measurement shows that a fixed seed makes runs repeat exactly, the gate is seeded. "Repeat exactly" is defined in the outcome table (row 1).

Draft values the owner was not asked about, which stand: `z_max` = 3.0 (a nominal 0.27% false-red rate per run); the per-line 0.30 band stays as the net for a single-line fault; an old-format baseline skips; the duration module gets its own pytest process whatever M5 shows; a bless takes 10 draws per line per session.

### Decided after the measurement

Two choices cannot be made until Phase M has produced numbers. Task M-A writes the numbers into "Phase M results" below and posts them on #2742; the owner then chooses, and the Phase G chain is cut with the choice written into its briefs.

**D1. What to do if the session effect is real.**

- *Decided by:* `s`, the between-session standard deviation of the common offset, measured on the sessions that match the gate's own condition (M4, pytest with the duration module alone; M6 if the gate is seeded and M6 did not repeat exactly), together with `t_reload`, the measured seconds for one extra model load (M3), and `s_block`, the between-block figure from M3.
- *The limits `s` is compared to* come from `s_max(S_b, M) = sqrt((SE_target^2 - W) / (1/S_b + 1/M))`, with `SE_target = |ln 0.80| / 3.84 = 5.81%` and `W` the within-session term at K = 3. With session A's spread they are **3.7%** (one bless session, one assert session), **4.8%** (four bless sessions, one assert session), **7.0%** (four bless sessions, three assert sessions of one draw each) and **7.9%** (eight and three). M-A recomputes all four from the measured spread.
- *No decision is needed* when `s` is at or below the first limit: the gate is one session at each end.
- *Options when `s` is above the first limit:*
  - (a) Bless from four sessions and keep one assert session. Reaches 20% up to the second limit. Costs nothing per assert run; a re-bless takes four sessions (about 1.7 GPU hours at 10 draws per line).
  - (b) Several sessions per assert run (task G6): M = 3 sessions of one pass each, same synthesis time, plus `2 * t_reload`. Reaches 20% up to the third or fourth limit. Fits the 8 minutes only if `t_reload` is small; M-A states the total. In-process reloads if `s_block >= 0.5 * s`, runner-spawned processes otherwise.
  - (c) One session, and accept the larger detectable change `1 - exp(-3.84 * SE)` that the measured `s` gives. M-A states that figure.
  - (d) Raise the per-run budget above 8 minutes.
  - (e) Make the pooled verdict advisory (printed, never red) and keep only the per-line band.
- *If `s` is above 10% with no condition explaining it* (outcome 5), only (c), (d) and (e) remain.

**D2. Per-card baselines.**

- *Decided by:* `d_card`, the difference between the mean common offset of the M7 sessions (the other card) and of the M2 sessions (the blessing card), with its standard error `SE_d` from the pooled within-session spread and the measured `s`.
- *No decision is needed* when `|d_card| <= 2 * SE_d` and `|d_card| <= 2%`: one baseline serves both cards.
- *Options otherwise:*
  - (a) The gate skips on a card whose device name differs from the baseline's `metadata.device_name`, the same class as the voice-mismatch skip.
  - (b) The baseline holds one entry set per device name, and each card is blessed separately.
- *If M7 was not run* (the second card was not available), Phase G ships (a) and D2 stays open until M7 is run. This is the conservative default: an unmeasured card is not compared.

## What the gate can and cannot detect today

### What the code does

- One synthesis per fixture line per run. Line 0 goes through `synthesise_or_skip`, the rest call `engine.synthesize` directly (`test_qwen_duration_golden.py:136-147`).
- Each line is judged alone: `compare_to_baseline(measured, base, tol=tol)` (`test_qwen_duration_golden.py:169-171`), which is `abs(actual - expected) / abs(expected) <= tol` on `sample_count` (`compare.py:117-122`, `:139-146`).
- `tol` is read from the baseline (`test_qwen_duration_golden.py:84`) and is `0.3` (`qwen-duration-baseline.json:3`).
- The reference is the mean of `BLESS_REPS = 5` draws per line after one discarded warm-up (`test_qwen_duration_golden.py:207`, `:241`, `:247-259`). Only the mean is written. The five draws, their spread and the session they came from are not recorded (`:254-259`).
- There is no seed and no generation argument anywhere on the path: the forward is `model.generate_voice_clone(text=[text], language=[lang], voice_clone_prompt=prompt)` (`main.py:9195-9197`), and `main.py` contains no `manual_seed` call.
- Durations are quantised to 0.08 s (one 1920-sample frame at 24 kHz): every value in `spread-report.json` is a multiple of 0.08.

### The recorded data

Session A is `spread-report.json` (N=10 per line, voice `cw_gpu_17b`, RTX 5070 Ti, produced by the standalone script). CV is the sample standard deviation over the mean, from that file's `stdev_sec` (a population figure, `measure_qwen_duration_spread.py:90`) times sqrt(10/9).

| line | mean (s) | CV | wall for 10 reps (s) |
|---|---|---|---|
| narrator-plain | 2.936 | 5.1% | 215.0 |
| numbers-and-year | 5.192 | 6.3% | 406.0 |
| abbreviations | 4.184 | 9.7% | 325.3 |
| quotes-and-punctuation | 3.752 | 9.0% | 282.4 |
| multi-sentence-group | 4.696 | 11.2% | 314.2 |

One pass over the five lines is 20.8 s of audio and took 154 s of wall time (1542.9 s for ten passes). That 154 s is the cost unit used below. It is the only recorded timing, on one card, on one day.

Three more sessions exist, all from PR #2739's review, same box, card and voice:

| session | how produced | n per line | per-line means (s) | mean log offset vs A |
|---|---|---|---|---|
| A | standalone script | 10 | 2.936 / 5.192 / 4.184 / 3.752 / 4.696 | 0 |
| B | `_bless` under pytest, round 1 (review pass 2, C1 evidence 1) | 5 | 3.248 / 5.216 / 4.544 / 4.368 / 5.200 | +8.8% |
| B2 | `_bless` under pytest, current entries (`qwen-duration-baseline.json:5-34`) | 5 | 3.584 / 5.632 / 4.592 / 4.288 / 5.312 | +12.6% |
| C | reviewer's own harness (review pass 2, C1 evidence 2), harness not recorded | 3 | 3.520 / 5.547 / 5.067 / 4.187 / 5.653 | +14.7% |

"Mean log offset" is the mean over the five lines of `ln(session mean / A mean)`: one number per session for a shift common to all lines.

### Arithmetic: power of today's gate

Idealised case first: the blessed value equals the true mean and there is no drift. A uniform speed-up by a fraction `r` moves each line's mean to `(1 - r)` of the reference; the line fails when a single draw lands below 0.70 of it. With a normal approximation, per-line `z = (0.70 - (1 - r)) / (CV * (1 - r))`, and the run is red when any of the five lines fails.

| uniform change | per-line fail probability (five lines, in table order) | run goes red |
|---|---|---|
| 15% | 0.03% / 0.3% / 3.4% / 2.5% / 5.8% | 11.5% |
| 20% | 0.7% / 2.4% / 9.9% / 8.2% / 13.2% | 30% |
| 25% | 9.6% / 14.5% / 24.6% / 22.9% / 27.6% | 68% |
| 27% | | 83% |
| 30% | 50% each | 97% |

So the gate reaches 80% power only at about a 27% change. A 15% change, the size #1994 was filed for, passes 8 runs in 9. This matches review pass 1's C2 ("a uniform 20% regression ... still green on all five in expectation").

False reds in the same idealised case: `2 * Phi(-0.30 / CV)` per line sums to about 1.0% per run with the sample CV (review pass 2 computed 0.63% with the population figure).

### What breaks the idealised case: the sessions disagree

The four sessions' common offsets are 0, +8.8%, +12.6% and +14.7%. If they were samples of one population, the offsets would scatter by the sampling error of a five-line mean: 1.2% for n=10, 1.7% for n=5, 2.2% for n=3. They scatter by 6.5%. Removing the sampling part leaves a between-session standard deviation of about **6.2%** (three degrees of freedom, so a 95% interval of roughly 3.5% to 23%).

Two readings fit those four points, and they lead to different designs:

1. **A real session effect of about 6%.** Every fresh process or model load draws a common speech-rate factor.
2. **One odd session.** A is the only session produced by the standalone script; B, B2 and C agree with each other to within 3.0%, against an expected sampling scatter of 1.9%, which leaves about 2.3% and is not distinguishable from zero.

Nothing recorded separates the two. The within-session spread is not stable either: review pass 2's N=8 on `narrator-plain` has a CV of 9.3% against A's 5.1%.

Consequences for today's gate:

- Its false-red rate depends on which session the bless landed in. Review pass 3 computed 4.15% per run for A's distribution against the current entries and 1.57% for C's means (finding D1). Neither is a durable figure.
- A session effect is common to all five lines, and so is a uniform speech-rate regression. The gate cannot tell them apart, and neither can any statistic built from one session at each end.

### Structural mismatches found in the code

These are verified in code. Whether they cause the drift is not known.

- **Bless and assert run in different process compositions.** The runner makes one pytest invocation over the whole `tests/golden` directory (`run-golden-tests.ps1:153`, `:162`; `scripts/lib/golden-bless-pytest-args.ps1:47`). A Qwen duration bless can only happen under an explicit `-k` (`run-golden-audio.mjs:234-236`; `golden-bless-pytest-args.ps1:48-50`), so it runs with only Qwen tests selected. A bare assert run selects everything, so the duration test runs after the Kokoro goldens, the Whisper content check and the 1.7B instruct golden in the same process (modules collect in name order: `test_cross_engine_sanity`, `test_golden_regression`, `test_instruct_golden`, `test_qwen_duration_golden`). The #5007 chain removes the instruct golden from that process and leaves the rest of the mismatch in place; see the next section.
- **The tolerance was measured in a third composition.** `measure_qwen_duration_spread.py` is a plain script that imports `main` and runs outside pytest (`:152-173`).
- **The degenerate-output guard is off under pytest and on in the script.** `conftest.py:24` sets `QWEN_DEGEN_GUARD=0` for every pytest run; the script does not load `conftest.py`, so it runs with the default, on (`main.py:1403`). The guard only acts on near-empty audio, so it should not move ordinary draws, but it is one more recorded difference between session A and the others. The recorder writes the value into every session record.
- **The voice is pinned by id only.** The mismatch check compares `entries[*].voice` to the resolved id (`test_qwen_duration_golden.py:123-126`). A voice re-designed under the same id changes the `.pt` and the whole duration distribution, and the gate would compare across it without noticing. The engine already has a file signature helper for the prompt cache (`_pt_file_sig`, `main.py:6918-6928`); it is inode, size and mtime, so it cannot be compared across boxes, and the gate needs a content hash instead.
- **A model load can differ in state.** The engine carries a guard for a load that silently produces near-empty audio and is cleared by reloading (`_guarded_base_synth`, `main.py:9142-9158`). That is a documented case of load-to-load variation in this model on this box. It is a reason to treat "one model load" as a possible unit of variation; it is not evidence that speech rate varies by load.

### #5007 and its chain

#5007 measured that a Whisper engine loaded in the same pytest process makes the instruct passage 20 to 30% slower per step. That is wall time. This gate measures decoded length, which does not depend on wall time, so #5007's finding does not transfer directly. What transfers is the mechanism: process composition changes how the Qwen forward runs, and the duration test's composition differs between bless and assert. Whether composition moves token counts is measurement M5.

The chain for #5007 exists: task children #5038 and #5039, verify child #5040, supervise child #5041, branch `fix/sidecar-5007-instruct-golden-own-process`. On 2026-12-04 all four are open, #5038 is claimed, and nothing has merged. Read from the briefs, the chain does this:

- #5038 adds two pure helpers to `scripts/lib/golden-bless-pytest-args.ps1`. `Get-GoldenSplitPytestArgs` returns two argv arrays: `Rest` (the normal argv plus `--ignore=<TestsDir>\test_instruct_golden.py`) and `Instruct` (the normal argv with the tests dir replaced by that one file). Selection is by path; the caller's `-k` is carried unchanged in both. `Merge-GoldenPytestExitCodes -RestCode -InstructCode` treats pytest's exit 5 (nothing collected) as neutral unless both are 5.
- #5039 adds `Invoke-GoldenPytestSplit` to the same lib (it always runs both processes) and replaces the single pytest invocation in `run-golden-tests.ps1` (`:153-168` today) with one call to it. `run-golden-audio.mjs` gets comment changes only.

Three consequences for this plan:

1. **It is a two-way split wired to one file, not a general list of isolated modules.** There is no "isolated list" to add the duration module to. Task G5 has to extend the helpers to a third process.
2. **The duration test stays in `Rest`.** After #5007 merges, a bare assert run executes it after the Kokoro goldens and the Whisper content check, but no longer after the instruct golden. A bless still runs under `-k qwen`, so its `Rest` process holds only `test_qwen_sanity` and the duration test. The bless and assert compositions still differ.
3. **The composition the current baseline was asserted under stops existing.** M5 therefore measures the `Rest` composition (`--ignore=tests\golden\test_instruct_golden.py`), which is what a bare run does once #5007 is merged. It passes that flag explicitly, so the result does not depend on whether #5007 has merged when the measurement runs.

Phase M does not touch the runner and does not depend on the #5007 chain. Task G5 does: it edits the functions that chain adds, so it starts only after that chain's PR is merged.

## Candidate designs

Common terms. `L` is the pooled statistic: the mean over the five lines of `ln(fresh mean / blessed mean)`. A uniform change `r` moves `L` by `ln(1 - r)` (15% is -16.3%, 20% is -22.3%). The within-session standard error of a five-line mean of single draws is `sqrt(sum of CV squared) / 5` = **3.83%**; it falls as `1/sqrt(K)` for K draws per line. `s` is the between-session standard deviation of the common offset. One session at bless and one at assert contributes `2 * s^2` to the variance of `L`. "Detectable" means the smallest uniform change caught with 80% power at a two-sided threshold of z = 3 (a nominal 0.27% false-red rate per run), which is 3.84 standard errors.

Cost per assert run is K passes plus the warm-up: 154 s per pass on the recorded card.

### A. K-draw mean at assert time, per-line band (the issue's proposal)

Keep `compare_to_baseline` per line, feed it the mean of K draws, tighten `tolerance` by `1/sqrt(K)`.

- Detectable effect, no drift: the band must clear the worst line. With K = 5 and the reference from 5 draws, the worst line's standard error is 11.2% * sqrt(1/5 + 1/5) = 7.1%, so a 3-sigma band is about 21% and a 15% change is still caught less than half the time on that line. The any-line rule adds a little.
- False positives: five separate tests per run, each with its own tail.
- Cost: K = 5 is 771 s (12.9 min).
- With drift: no help. The session offset moves every line's mean and no K reduces it.

Rejected as the primary statistic. It spends five times the synth time and still treats five measurements of one quantity as five separate gates.

### B. Pooled log-ratio with a variance-derived threshold

Compute `L` across the five lines and compare `|L|` to `3 * SE`, where the standard error comes from the per-line spread stored in the baseline.

| K (assert) | n per line at bless | SE of L, s = 0 | detectable, s = 0 | detectable, s = 2.3% | detectable, s = 6.2% | cost |
|---|---|---|---|---|---|---|
| 1 | 5 | 4.2% | 15% | 18.5% | 31% | 154 s |
| 2 | 5 | 3.2% | 11.6% | | | 309 s |
| 3 | 5 | 2.8% | 10.2% | 15.2% | 30% | 463 s |
| 5 | 5 | 2.4% | 8.9% | 14.4% | 30% | 771 s |
| 5 | 10 | 2.1% | 7.7% | | | 771 s |

- With no drift this catches a 15% change at K = 1, the same synth cost as today. Pooling the five lines is worth more than K = 5 on design A.
- False positives: one test per run at z = 3. The nominal 0.27% holds only if the variance model is right, which is what the measurement step checks.
- With a 6% session effect the detectable change is about 30% whatever K is. That is no better than today.
- A single-line fault (one line truncated to half) moves `L` by only -13.9%, so a per-line gross band stays alongside it.

### C. Significance test at assert time (Welch)

Store the bless draws, take K fresh draws, run a two-sample test per line or pooled.

- With K of 2 or 3 the fresh-sample variance estimate is too unstable to use: the two-sided 0.27% critical value of t on 2 degrees of freedom is about 19. Using the stored bless variance instead makes this design B.
- The recorded data already shows the failure mode. Review pass 2 computed z = +3.98 and +3.50 between sessions A and B on two lines with nothing regressed. A within-session significance test is the most sensitive design to exactly the between-session effect that is not yet understood, so it goes red the most.

Rejected as stated. Its sound part (a threshold computed from recorded variance, not picked) is design B.

### D. A statistic that cancels session drift (same-session reference)

Divide by something measured in the same session so the session factor cancels.

- A reference from the same model (a canary line, or one line against another) carries the same session factor and also the same uniform regression. The ratio cancels both. It can only see changes that are not uniform across lines, for example a change in how pauses at punctuation are rendered.
- A reference from another engine (Kokoro is deterministic in length) does not share the drift, so it cancels nothing.

Rejected as the primary statistic: the regression this gate exists for is uniform, and a uniform change is the one thing this design cannot see. Line-against-line contrasts are a possible later diagnostic and are out of scope.

### E. Seeded draws (common random numbers)

Call `torch.manual_seed(seed)` (and the CUDA equivalent) in the test immediately before each synthesis, with a fixed list of K seeds per line. Test-side only; no product code changes.

- If decode is reproducible under a seed on one box and build, an unchanged build reproduces the blessed draws exactly: no within-session noise and no RNG-caused drift, so the false-red rate in the unchanged case is near zero.
- After any change that perturbs the logits (a real regression, or a benign torch or driver bump) the trajectories are new draws, and the comparison is design B with K seeds. So power is never worse than B.
- It also makes the measurement study cleaner: with the RNG fixed, any remaining difference between sessions is state, not sampling.
- Not known: whether `qwen-tts` samples from the torch global generators, and whether the forward is deterministic under a seed given fp16 autocast, TF32 (`main.py:547-548`) and the attention implementation. Measurement M1 answers both. Seeding before each call also makes the result independent of how many random numbers earlier tests consumed.

### F. Sessions as the unit: several loads at each end

If the session effect is real and cannot be controlled, the only thing that shrinks it is more sessions: bless from `S_b` sessions and assert over `M`, giving `s^2 * (1/S_b + 1/M)` plus the within term.

| S_b | M | draws per line per assert session | SE of L at s = 6.2% | detectable | cost |
|---|---|---|---|---|---|
| 4 | 1 | 3 | 7.4% | 25% | 463 s |
| 4 | 3 | 1 | 5.3% | 18.5% | 463 s + 2 reloads |
| 8 | 4 | 1 | 4.3% | 15.3% | 617 s + 3 reloads |

"Session" here is either an in-process unload and reload of the Base model or a fresh process; which one reproduces the effect is measurement M3. Reload time is not recorded anywhere.

### G. Process isolation

Run the duration module in its own pytest invocation so bless and assert have the same composition.

- On its own it changes neither power nor cost. It removes one uncontrolled difference between the two ends of the comparison, and it is required for F if a session must be a fresh process.
- It is a correctness condition for any of the designs: a comparison whose two sides are produced under different conditions by construction is not a regression test of the thing it names.

### H. Greedy or temperature-zero decode in the test

Rejected. The plain synth path has no generation-argument seam (`main.py:9195-9197`), so it needs product code, and it would test a decode mode production never uses: a regression in the sampling defaults, which is one way speech rate can move, would be invisible.

### I. More fixture lines instead of more draws

Ten lines at K = 1 cost and gain about the same as five lines at K = 2, and add text variety. Not taken here because it invalidates the only recorded spread data. Out of scope; see below.

## Recommended path

**Build design B on a baseline that records its own draws and sessions, give the duration module its own pytest process (G), seed it if Phase M says seeding repeats exactly (E, owner decision 3), and let the measured `s` set the session counts (F, with one session at each end as the default).** One statistic, one baseline format, one code path; the measurement fills in numbers, not architecture.

- **Statistic.** `L` = mean over lines of `ln(mean of fresh draws / mean of blessed draws)`. Variance of `L` = `s^2 * (1/S_b + 1/M)` + `(1/25) * sum over lines of CV_i^2 * (1/n_fresh_i + 1/n_bless_i)`. Red when `|L| > z_max * sqrt(variance)`. `CV_i` comes from the baseline's stored draws, pooled within session, with a floor of one frame over the line's mean so that a small sample of identical draws cannot produce a zero standard error.
- **Seeded mode (only in outcome 1).** The bless also records the sample counts of K fixed seeds per line. An assert run draws the same seeds. If every count equals its recorded one, the run is green and stops: an identical decode cannot be a duration regression. If any differs, the same draws go through the pooled statistic above against the unseeded reference. So seeding removes false reds in the unchanged case and never changes the power.
- **Per-line gross band.** `tolerance` (0.30) stays, applied to each line's fresh mean, as the net for a single-line fault. It is no longer the speech-rate gate.
- **Baseline format.** Each entry keeps `sample_count` and `duration_sec` as the mean, and gains `draws`: a list of sessions, each a list of `sample_count`s. A top-level `pooled` block holds `z_max`, `sigma_session`, `assert_reps` (K), `assert_sessions` (M), and `seeds` (a list, or `null`). `metadata` gains the voice `.pt` SHA-256, device name, attention implementation and session count. `pooled` is hand-set from Phase M and never written by a bless, the same rule `tolerance` follows today (`test_qwen_duration_golden.py:261-264`).
- **Bless and assert counts are separate.** A bless is rare and an assert is routine, so the bless takes 10 draws per line per session and the assert takes K.
- **Values fixed now.** `z_max` 3.0, K 3 (owner decision 2). **Values Phase M fixes:** `sigma_session`, `seeds`, `assert_sessions` and the number of bless sessions.
- **An old-format baseline** (no `draws`) skips with a re-bless message, the same class as the existing unblessed skip (`test_qwen_duration_golden.py:93-101`).

### Which result selects which design

The statistic and the baseline format are the same in every outcome. Phase M sets the parameters and decides whether task G6 exists. `s` here is the M4 figure (pytest, duration module alone); the 3.7% limit is `s_max(1, 1)` from decision D1 and is recomputed by M-A.

| outcome | evidence | selected |
|---|---|---|
| 1. Seed fixes it | Every seeded session that ran as a plain script (M1-s1, M1-s2, M6-s1, M6-s2) has identical sample counts, and the seeded pytest-alone session (M6-s3) is identical to them or, failing that, a second pytest-alone seeded session is identical to M6-s3 | Seeded gate, K = 3 seeds per line, one session at each end. G6 not needed. If the pytest-`Rest` seeded session (M6-s4) differs, that is recorded as evidence that composition changes the decode; G5 already isolates the module. |
| 2. Small session effect | Not outcome 1, and `s` is at or below 3.7% | Unseeded B, K = 3, one session at each end. G6 not needed. |
| 3. Per-load effect | Not outcome 1, `s` above 3.7% and at or below 10%, and M3's `s_block >= 0.5 * s` | Owner decision D1. If option (b): G6 with in-process reload blocks. |
| 4. Per-process effect | Not outcome 1, `s` above 3.7% and at or below 10%, and M3's `s_block < 0.5 * s` | Owner decision D1. If option (b): G6 with the runner spawning M processes. |
| 5. Unbounded | `s` above 10% | Stop before Phase G. Owner decision D1, options (c) to (e). |

`s` is estimated from three or four sessions, so its interval is wide. The table uses the point estimate; M-A reports the 95% interval beside it, and the owner sees both.

## Phase M: measurement (on-box chain)

Phase M is one chain and one PR: three code tasks that need no GPU, then nine on-box steps, then one analysis step. It ships a recording tool, raw data and a results note. It ships no gate behaviour, so it adds no on-box acceptance register row (the measurement is its own acceptance) and no release-notes line (say so in the PR body).

**Every Phase M code task edits files under `server/tts-sidecar/**`.** From the first such commit on, every push of the chain branch runs the local sidecar test step (up to about 7 minutes), including the later pushes that add only data under `docs/`. Launch every push detached and poll it.

### Terms used by every Phase M step

- `$WT`: the chain's own worktree (suggested `C:\Claude\Projects\wt-2742-duration-measure`, branch `test/sidecar-2742-duration-measurement`). Never the primary checkout.
- `$PY = C:\Claude\Projects\Audiobook-Generator\server\tts-sidecar\.venv\Scripts\python.exe`. The primary checkout's sidecar venv, used to execute only. Nothing is written to the primary checkout. The worktree needs no `.venv` junction: the scripts and tests put their own sidecar root on `sys.path`, so `$PY` runs the worktree's `main.py`.
- `$OUT = $WT\docs\testing\qwen-duration-drift\sessions.jsonl`. Append-only. One JSON object per line, one per session (per block for M3).
- **Pytest working directory:** `$WT\server\tts-sidecar` (where `pytest.ini` is).
- **Narrow test command** for the code tasks, from that directory: `& $PY -m pytest <test file> -q`.

### M-C1. Variance helper and report

- **What.** A pure, stdlib-only module that reads session records and computes everything the analysis needs, with a command-line report.
- **Files.** New `server/tts-sidecar/tests/golden/duration_stats.py`; new `server/tts-sidecar/tests/golden/test_duration_stats.py` (no pytest marker, so it runs in the fast tier: `run-tests.ps1:56`).
- **Contents.** `load_sessions(path)`; `variance_components(sessions)` returning the per-line within-session CV pooled over sessions, each session's common offset (mean over lines of `ln(session line mean / line mean over the sessions compared)`), `s` (the variance of the offsets minus their mean sampling variance, floored at zero) with a 95% interval, lag-1 autocorrelation of draws within a session, and the mean correlation between lines within a session; `seeded_identical(sessions)`; `s_max(cv_by_line, k, n_bless, s_b, m, target=0.20, z=3.0, power_z=0.84)`; `outcome_row(...)` implementing the outcome table above; and `python duration_stats.py --jsonl <path> --report`, which prints the "Phase M results" table as markdown.
- **Acceptance.**
  - `test_variance_components_separates_session_from_within`: synthetic sessions with a known injected common offset recover `s` within 20% of the injected value. Mutation that must turn it red: return the total variance of the offsets as `s^2` (skip subtracting the sampling term).
  - `test_s_is_zero_when_sessions_differ_only_by_sampling`. Mutation: remove the floor at zero and the subtraction.
  - `test_seeded_identical_requires_every_count_equal`: one differing count makes it false. Mutation: compare line means instead of counts.
  - `test_s_max_matches_the_plan_figures`: with session A's CVs (5.1, 6.3, 9.7, 9.0, 11.2%) at K = 3 and 10 bless draws per session it returns 3.7%, 4.8%, 7.0% and 7.9% (to one decimal) for (1,1), (4,1), (4,3) and (8,3). Mutation: drop the `1/n_bless` term.
  - `test_outcome_row_follows_the_table`: one case per row. Mutation: compare `s_block` to `s` without the 0.5 factor.
  - The module imports nothing outside the standard library (assert it by reading its own import statements, as invariant 5 requires).
  - `& $PY -m pytest tests\golden\test_duration_stats.py -q` is green; paste the summary line and each mutation's red output.
- **Not in scope.** The pooled gate statistic and verdict (G1). Any model call. `compare.py`.

### M-C2. Session recorder in the spread script

- **What.** `measure_qwen_duration_spread.py` gains a recording mode that appends one provenance-stamped record per session to a JSONL file. The existing `--repeats` / `--out` report (`:107-149`, `:152-169`) keeps working unchanged.
- **Files.** `server/tts-sidecar/tests/golden/measure_qwen_duration_spread.py` (`:107-169`); `server/tts-sidecar/tests/golden/test_measure_qwen_duration_spread.py` (existing cases at `:25-83` stay green and unedited).
- **Contents.** `record_session(engine, voice, fixture, *, label, condition, repeats, seeds, reload_blocks, jsonl_path, seed_fn, clock)`, driven by a stub engine in tests. Flags: `--label`, `--jsonl`, `--seeds a,b,c` (one draw per seed per line; an error if `--repeats` is also given), `--reload-blocks N` (N blocks of `--repeats` draws per line with `engine.unload()` (`main.py:8070`) between blocks; the next call reloads lazily). Draw order is pass-major: one pass over the five lines, repeated, so a line is not confounded with time in the process. One discarded warm-up call per block, as today (`:114`). Seeding calls `torch.manual_seed(seed)` and `torch.cuda.manual_seed_all(seed)` immediately before the synthesis; it lives in the script, not in `main.py`.
- **Each record carries:** `schema`, `label`, `condition` (`script`, `pytest-alone` or `pytest-rest`), UTC start time, boot time (from system uptime, stdlib), process id, block index, `warmup_sec` (wall time of the warm-up call, which includes the model load; for M3 this is `t_reload`), device name as torch reports it, the `QWEN_DEVICE` value, driver version (from `nvidia-smi`, `null` if that fails), `qwen-tts` and torch versions, the attention implementation (the attribute `main.py:7430` reads, `null` if absent), the `QWEN_DEGEN_GUARD` value, voice id, SHA-256 of the voice `.pt` (path from `QwenEngine._voice_paths`, `main.py:7979`), the seed list or `null`, sample rate, and per line the ordered draws, each with its call index in the process, its seed or `null`, `sample_count` and wall seconds.
- **Acceptance** (new cases in `test_measure_qwen_duration_spread.py`, stub engine, no GPU):
  - `test_session_record_carries_provenance`. Mutation: drop the voice hash from the record.
  - `test_draws_are_pass_major_and_ordered`: an ordered call log, not a count. Mutation: loop line-major.
  - `test_seed_is_set_before_every_synthesis`: the injected `seed_fn` is called once before each timed call with the right seed. Mutation: seed once per line.
  - `test_reload_blocks_unload_between_blocks_and_write_one_record_each`: the stub counts `unload()` calls (N minus 1) and the file gains N lines. Mutation: unload after the last block as well, or never.
  - `test_duplicate_label_is_refused`: appending a label already in the file exits non-zero and writes nothing. Mutation: remove the check.
  - `test_record_is_appended_not_rewritten`: an existing line is byte-identical afterwards. Mutation: open the file with `"w"`.
  - `& $PY -m pytest tests\golden\test_measure_qwen_duration_spread.py -q` is green; paste the summary line and each mutation's red output.
- **Not in scope.** `main.py` (no seeding or generation arguments in product code). The golden test file. Running the script against a real model.

### M-C3. Recording entry point under pytest

- **What.** M4, M5 and half of M6 must run inside pytest, because pytest composition is one of the things being measured. A golden-marked test module calls `record_session` when an environment variable names the output file, and skips otherwise.
- **Files.** New `server/tts-sidecar/tests/golden/test_qwen_duration_record.py` (marked `golden`; its name sorts after `test_qwen_duration_golden.py`, and contains `qwen_duration`, so a bare bless's `-k 'not qwen_duration'` deselects it, `golden-bless-pytest-args.ps1:48-50`); new `server/tts-sidecar/tests/test_qwen_duration_record_gating.py` (unmarked, the pattern `tests/test_qwen_duration_bless_gating.py:1-10` describes).
- **Contents.** Reads `GOLDEN_DURATION_RECORD` (the JSONL path; unset means skip with a reason), `GOLDEN_DURATION_LABEL`, `GOLDEN_DURATION_CONDITION`, `GOLDEN_DURATION_REPEATS` (default 4) and `GOLDEN_DURATION_SEEDS` (optional). It never asserts on durations and never writes a baseline.
- **Acceptance** (in `test_qwen_duration_record_gating.py`, stub engine):
  - `test_record_test_skips_when_the_env_is_unset`. Mutation: default the path to a file in the tests directory.
  - `test_record_test_passes_label_condition_repeats_and_seeds_through`. Mutation: ignore `GOLDEN_DURATION_SEEDS`.
  - `test_record_test_never_reads_or_writes_the_baseline`: the baseline path is not opened. Mutation: call `_bless`.
  - `& $PY -m pytest tests\test_qwen_duration_record_gating.py -q` is green; paste the summary line and each mutation's red output.
- **Not in scope.** `run-golden-tests.ps1`, `scripts/lib/golden-bless-pytest-args.ps1`, `scripts/run-golden-audio.mjs` (the #5007 chain is editing them). The duration golden test itself.

### On-box steps: what every one of them shares

- **Hardware.** The box with the RTX 5070 Ti attached (the card every recorded session used; the baseline's `_comment` names it as `QWEN_DEVICE=cuda:1`). On 2026-12-04 only the RTX 4070 Laptop was visible to `nvidia-smi`, so the eGPU must be attached first. If the 5070 Ti is absent, post `AGENT BLOCKED` naming that; do not substitute the other card.
- **Environment for every session.**
  - `QWEN_VOICES_DIR=C:\AudiobookWorkspace\voices\qwen` (where `cw_gpu_17b.pt` is on this box; the worktree has no `voices/` and needs none for Qwen, whose weights are in the default Hugging Face cache, `main.py:11625-11638`).
  - `GOLDEN_QWEN_VOICE=cw_gpu_17b`.
  - `QWEN_DEVICE=cuda:<index of the 5070 Ti>`. Never `CUDA_VISIBLE_DEVICES` (`measure_qwen_duration_spread.py:26-29`).
  - `GOLDEN_BLESS` unset. Check it.
- **The GPU must be idle.** Before each session: `nvidia-smi --query-compute-apps=pid,name,used_memory --format=csv` shows no process on the target card. If one is there (a Castwright sidecar, Ollama, a llama-server, another lane), post `AGENT BLOCKED` naming it. Do not stop it.
- **One session at a time, each in a fresh process, launched detached and polled.** A session runs 8 to 45 minutes. Write a small `.ps1` under `%OE_RUN_SCRATCH%` that sets the environment, runs the command with all output redirected to a log file under `%OE_RUN_SCRATCH%`, and appends a last line `EXIT=<code>`. Start it with `Start-Process powershell -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',<script> -WindowStyle Hidden`. Poll the log once a minute for the `EXIT=` line. Never run it in the foreground, never start a second session while one is running, and never retry a slow one in parallel.
- **After each session.** Check `EXIT=0`; check `$OUT` gained exactly the expected number of lines; check the new record's device name contains `5070 Ti` (M7: the other card) and its voice hash equals the first record's. A session that failed is rerun under a new label with `-r2` appended; a record already written stays in the file.
- **Commit.** One commit per step, containing only `$OUT` and one line per session appended to `$WT\docs\testing\qwen-duration-drift\results.md` (label, UTC time, wall minutes, anything odd). `git status --short` must show nothing else. Push detached (the branch diff touches `server/tts-sidecar/**`).
- **Record for each step:** the wall time, the GPU's memory in use before the session, and the log's last 20 lines in the receipt.

In the commands below, `$SCRIPT = $WT\server\tts-sidecar\tests\golden\measure_qwen_duration_spread.py`.

### M-B0. Preflight (about 5 minutes, GPU)

- Confirm the hardware, the idle GPU and the environment above. Confirm `Test-Path C:\AudiobookWorkspace\voices\qwen\cw_gpu_17b.pt` and that `$PY` exists.
- Smoke: `& $PY $SCRIPT --label smoke --repeats 1 --jsonl $env:OE_RUN_SCRATCH\smoke.jsonl` (one pass, about 3 minutes plus the model load). Launch detached and poll.
- Record: the device name and index, the driver version, the voice hash, the wall time of one pass, and `warmup_sec`. If one pass takes more than twice the recorded 154 s, say so in the receipt: every duration below scales with it.
- Commit: `results.md` created with those figures. The smoke JSONL is not committed.

### M-B1. M1, seed reproducibility (2 sessions, about 8 minutes each)

- `& $PY $SCRIPT --label M1-s1 --seeds 101,202,303 --jsonl $OUT`, then, as a new process after the first has exited, the same with `--label M1-s2`.
- Record: whether the two records' sample counts are identical, draw for draw (`& $PY $WT\server\tts-sidecar\tests\golden\duration_stats.py --jsonl $OUT --report` prints it). Write "M1 identical: yes" or "no" into `results.md`. This decides whether M-B7 runs.

### M-B2. M2, unseeded script, first sitting (2 sessions, about 10.5 minutes each)

- `& $PY $SCRIPT --label M2-s1 --repeats 4 --jsonl $OUT`, then `--label M2-s2` as a new process.
- Record: each session's five line means.

### M-B3. M3, reload blocks in one process (1 session, about 45 minutes)

- `& $PY $SCRIPT --label M3 --repeats 4 --reload-blocks 4 --jsonl $OUT`. It writes four records.
- Record: each block's `warmup_sec` (this is `t_reload`), and each block's five line means.

### M-B4. M4, pytest with the duration recorder alone, first sitting (2 sessions, about 10.5 minutes each)

- Working directory `$WT\server\tts-sidecar`. Extra environment: `GOLDEN_DURATION_RECORD=$OUT`, `GOLDEN_DURATION_CONDITION=pytest-alone`, `GOLDEN_DURATION_REPEATS=4`, `GOLDEN_DURATION_LABEL=M4-s1` (then `M4-s2`).
- `& $PY -m pytest tests\golden\test_qwen_duration_record.py -m golden -q -rs -s`.
- Record: each session's five line means, and that the log shows one test passed, none skipped.

### M-B5. M5, pytest `Rest` composition, first sitting (2 sessions, about 10.5 minutes each plus the Kokoro and Whisper goldens, whose time is not recorded anywhere)

- Working directory `$WT\server\tts-sidecar`. Extra environment: `GOLDEN_DURATION_RECORD=$OUT`, `GOLDEN_DURATION_CONDITION=pytest-rest`, `GOLDEN_DURATION_REPEATS=4`, `GOLDEN_DURATION_LABEL=M5-s1` (then `M5-s2`), `KOKORO_MODEL_PATH=C:\Claude\Projects\Audiobook-Generator\server\tts-sidecar\voices\kokoro\kokoro-v1.0.onnx`, `KOKORO_VOICES_PATH=C:\Claude\Projects\Audiobook-Generator\server\tts-sidecar\voices\kokoro\voices-v1.0.bin` (the engine reads them at `main.py:3309-3316` and the golden's own weights check uses the engine's resolved paths, `test_golden_regression.py:111`; without them the Kokoro goldens skip in a worktree and the composition is wrong). `GOLDEN_ASR` unset, so the Whisper content check runs; its first run downloads about 145 MB.
- `& $PY -m pytest tests\golden -m golden -q -rs -s --ignore=tests\golden\test_instruct_golden.py`.
- A red Kokoro or duration golden in this run does not matter and is not investigated here. What matters: the log shows `test_kokoro_golden_lengths_match_baseline` and `test_kokoro_golden_content_matches_baseline` ran (passed or failed, not skipped), and the recorder test passed.
- Record: each session's five line means, the wall time of the whole run, and which tests ran, skipped and failed.
- After the run, `git -C $WT status --short` must show only `$OUT` and `results.md`. If a baseline file changed, `GOLDEN_BLESS` leaked in: restore the file and post `AGENT BLOCKED`.

### M-B6. Second sitting: M2, M4 and M5 again (4 sessions, about 45 minutes plus M5's goldens)

- **Precondition, checked from the JSONL:** the box has been rebooted since M-B5 (the recorder's boot time differs from every earlier record's) and the UTC date is later than M-B2's. If not, post `AGENT BLOCKED` saying a reboot and a later day are needed. All four sessions recorded before this plan came from one day, which is the weakness being fixed.
- Sessions: `M2-s3` and `M2-s4` (the M-B2 command), `M4-s3` (the M-B4 command), `M5-s3` (the M-B5 command).
- Record: as in those steps.

### M-B7. M6, seeded sessions on the second sitting (4 sessions, about 8 minutes each). Only if M-B1 wrote "M1 identical: yes"

- If M1 was not identical, write "M6 skipped: M1 not identical" in `results.md`, commit, and close the step.
- Same boot as M-B6 (so it is a different boot and day from M1).
- `M6-s1` and `M6-s2`: `& $PY $SCRIPT --label M6-s1 --seeds 101,202,303 --jsonl $OUT` (then `M6-s2`).
- `M6-s3`: the M-B4 command with `GOLDEN_DURATION_LABEL=M6-s3`, `GOLDEN_DURATION_SEEDS=101,202,303`, and `GOLDEN_DURATION_REPEATS` unset.
- `M6-s4`: the M-B5 command with `GOLDEN_DURATION_CONDITION=pytest-rest`, `GOLDEN_DURATION_LABEL=M6-s4` and `GOLDEN_DURATION_SEEDS=101,202,303`.
- If `M6-s3` differs from the script sessions, run one more, `M6-s5`, identical to `M6-s3` (outcome row 1 needs to know whether pytest-alone repeats itself).
- Record: for each session, whether its counts equal M1-s1's.

### M-B8. M7, the other card (2 sessions, about 10.5 minutes each on the recorded timing; the 8 GB card's speed is not recorded). Optional

- Needs both cards attached. `QWEN_DEVICE=cuda:<index of the RTX 4070 Laptop>`. If the step cannot run, write "M7 not run" in `results.md`, commit, and close it: decision D2 then takes its default.
- `& $PY $SCRIPT --label M7-s1 --repeats 4 --jsonl $OUT`, then `M7-s2`.
- Record: each session's five line means and the device name in the record.

### M-A. Analysis (no GPU, a few minutes)

- **What.** Turn `$OUT` into the parameter table, name the outcome row, and put the two open decisions in front of the owner.
- **Steps.**
  1. `& $PY $WT\server\tts-sidecar\tests\golden\duration_stats.py --jsonl $OUT --report`. Paste its output into `docs/testing/qwen-duration-drift/results.md` under a heading "Analysis".
  2. Fill in "Phase M results" in this plan (the table below) from that output, and state the outcome row (1 to 5) with the evidence the table's row names.
  3. Rewrite decision D1's limits with the recomputed `s_max` figures, and state, for the measured `s`: which limit it is under, the detectable change for option (c), and the run time for option (b) (`3 * pass + 2 * t_reload + load`).
  4. State `d_card` and `SE_d` for D2, or "M7 not run".
  5. Post a comment on #2742 with the outcome row, the table, and the D1 and D2 options that remain open. Do not choose between them.
- **Files.** `docs/testing/qwen-duration-drift/results.md`, `docs/features/297-qwen-duration-gate-power.md` ("Phase M results" and D1's figures only).
- **Acceptance.** Every cell of "Phase M results" is filled or says "not run"; the outcome row named is the one `outcome_row()` returns for the recorded data (paste its output); the session count per condition in the table equals the count of labels in `$OUT`.
- **Not in scope.** Any gate code. Choosing D1 or D2. Editing the baseline.

### Phase M results

Filled in by M-A. Empty until then.

| quantity | value | from |
|---|---|---|
| Wall time of one pass over the five lines | | M-B0, all sessions |
| `t_reload` (seconds for one model load) | | M3 `warmup_sec` |
| Within-session CV per line (pooled) | | M2, M4 |
| Lag-1 autocorrelation within a session | | M2 to M5 |
| Mean correlation between lines within a session | | M2 to M5 |
| `s`, script sessions (95% interval) | | M2 |
| `s`, pytest-alone sessions (95% interval) | | M4 |
| `s`, pytest-`Rest` sessions (95% interval) | | M5 |
| `s_block`, reload blocks in one process | | M3 |
| Mean offset, pytest-alone minus script (with its standard error) | | M4, M2 |
| Mean offset, pytest-`Rest` minus pytest-alone (with its standard error) | | M5, M4 |
| Seeded script sessions identical | | M1, M6-s1, M6-s2 |
| Seeded pytest-alone identical to script | | M6-s3 (M6-s5) |
| Seeded pytest-`Rest` identical to script | | M6-s4 |
| `d_card` and `SE_d` | | M7, M2 |
| `s_max` at (1,1), (4,1), (4,3), (8,3) | | recomputed |
| **Outcome row** | | the table above |

## Phase G: gate code

Cut as a second chain after Phase M's PR has merged and the owner has answered D1 and D2. Each task is one commit. Tasks G1 to G4 and G6 edit files under `server/tts-sidecar/**`; G5 edits `server/tts-sidecar/run-golden-tests.ps1`. So every push of this chain's branch runs the local sidecar test step (up to about 7 minutes): launch each push detached and poll it.

The narrow test command is the same as in Phase M: from `<worktree>\server\tts-sidecar`, `& $PY -m pytest <test file> -q`.

**What cannot be fixed until Phase M is done:**

| detail | where it lands | fixed by |
|---|---|---|
| `pooled.sigma_session` | G7 (hand-set), used by G1's replay test | `s` for the gate's condition |
| `pooled.seeds` (a list, or `null`) and whether G3 has the exact-match short-circuit switched on | G3, G7 | outcome row 1 or not |
| `pooled.assert_sessions` (M) and the number of bless sessions | G2, G3, G7 | D1 |
| Whether G6 exists, and its form (reload blocks or runner processes) | G6 | D1, `s_block` |
| Device rule: skip on another card, or entries per card | G2, G3 | D2 |
| The replay test's expected red rate at a 20% shift | G1 | the recorded sessions |
| The on-box row's expected spread of z | G7 | `s`, seeded or not |

Fixed now and not waiting: the statistic, `z_max` = 3.0, K = 3, the baseline's field names, the per-line band, the old-format skip, the voice hash check, the third pytest process.

### G1. Pooled statistic and verdict

- **What.** The gate arithmetic, pure, with a replay test on the sessions Phase M recorded.
- **Files.** `server/tts-sidecar/tests/golden/duration_stats.py` and `test_duration_stats.py` (both from M-C1); new fixture `server/tts-sidecar/tests/golden/qwen-duration-sessions.jsonl`, a byte copy of `docs/testing/qwen-duration-drift/sessions.jsonl` (tests read the fixture; the `docs/` file stays the record of the measurement).
- **Contents.** `pooled_log_ratio(fresh, baseline)` and `pooled_verdict(fresh, baseline, pooled)` implementing the statistic in "Recommended path", including the one-frame floor on `CV_i`.
- **Acceptance.**
  - `test_uniform_20pct_shift_is_red_at_k3`, `test_no_shift_is_green`, `test_session_term_widens_the_threshold`, `test_zero_spread_uses_the_frame_floor`, `test_slowdown_is_red_too`. Mutations, one per test: average the ratios without the log; drop the `1/n_bless` term; drop the session term; remove the frame floor; drop `abs()`.
  - `test_recorded_sessions_replay`: each recorded session of the gate's condition, judged against a baseline built from the others with the `pooled` values Phase M fixed, is green; the same session with every count scaled by 0.80 is red in at least 80% of cases. (The 80% figure is the target; if the recorded data cannot support it, that is a Phase M finding, and this task stops and reports instead of lowering it.) Mutation: scale by 1.0 in the red half.
  - `test_fixture_matches_the_committed_measurement`: the fixture's bytes equal the `docs/` file's. Mutation: append a line to the fixture.
  - `& $PY -m pytest tests\golden\test_duration_stats.py -q` is green.
- **Not in scope.** The golden test file, the baseline file, the runner.

### G2. Baseline format and bless

- **What.** `_bless` records every draw and the provenance, and never writes a threshold.
- **Files.** `server/tts-sidecar/tests/golden/test_qwen_duration_golden.py` (`BLESS_REPS` at `:207`, `_bless` at `:210-279`); `server/tts-sidecar/tests/test_qwen_duration_bless_gating.py` (existing cases at `:112`, `:167`, `:225` stay green).
- **Contents.** 10 draws per line per session; each entry gains `draws` (a list of sessions); `metadata` gains the voice `.pt` SHA-256, device name, attention implementation and session count; `tolerance` and `pooled` are left exactly as found. In seeded mode (`pooled.seeds` is a list) the bless also records the seeded draws' sample counts. If D1 chose several bless sessions, a bless under an explicit environment flag appends a session instead of replacing the entries. If D2 chose entries per card, entries are keyed by device name.
- **Acceptance.** `test_bless_records_every_draw` (mutation: store only the mean); `test_bless_never_touches_pooled` (mutation: write `pooled.sigma_session` from the bless); `test_bless_records_the_voice_hash_and_device` (mutation: drop the hash); in seeded mode `test_bless_records_the_seeded_counts` (mutation: record unseeded draws under the seeded key); if appending is in, `test_bless_append_adds_a_session_and_keeps_the_others` (mutation: overwrite). `test_bless_averages_across_reps` and `test_bless_tolerance_never_touched` stay green. `& $PY -m pytest tests\test_qwen_duration_bless_gating.py -q` is green.
- **Not in scope.** The assert loop (G3). Re-blessing the committed baseline (G7): until then the committed file is old-format.

### G3. Assert loop

- **What.** K draws per line, the per-line band on each line's mean, the pooled verdict, and a failure message a person can read.
- **Files.** `server/tts-sidecar/tests/golden/test_qwen_duration_golden.py` (`:81-173`); `server/tts-sidecar/tests/test_qwen_duration_bless_gating.py` (existing cases at `:306`, `:354`, `:396`, `:439`, `:483` stay green).
- **Contents.** K = `pooled.assert_reps` passes; seeded when `pooled.seeds` is a list, with the exact-match short-circuit; `compare_to_baseline` (`compare.py:125-148`) on each line's mean with `tolerance`; `pooled_verdict`; on red, a message with `L`, its z, the threshold and a per-line table; an old-format baseline (no `draws`) skips; the D2 device rule. Only the first synthesis may skip (`:144-147`).
- **Acceptance** (stub engine): `test_assertion_loop_takes_k_draws_per_line` (mutation: use only the first of the K draws); `test_assertion_loop_is_red_on_a_uniform_shift_inside_the_per_line_band` (every line 20% short: band green, pooled red; mutation: skip the pooled verdict); `test_assertion_loop_is_red_on_one_truncated_line` (mutation: skip the per-line band); `test_assertion_loop_skips_an_old_format_baseline` (mutation: fall through to the old comparison); in seeded mode `test_assertion_loop_is_green_without_statistics_when_every_seeded_count_matches` and `test_assertion_loop_falls_through_to_the_pooled_verdict_when_a_seeded_count_differs` (mutation for the second: return green on a mismatch). `& $PY -m pytest tests\test_qwen_duration_bless_gating.py -q` is green.
- **Not in scope.** `compare.py`. Seeding or generation arguments in `main.py`. Several sessions per run (G6).

### G4. Pin the voice artifact

- **What.** Skip when the resolved voice's `.pt` content differs from the blessed one, the same class as the id mismatch (`test_qwen_duration_golden.py:123-133`).
- **Files.** `server/tts-sidecar/tests/golden/test_qwen_duration_golden.py` (`:103-133`); `server/tts-sidecar/tests/test_qwen_duration_bless_gating.py`.
- **Acceptance.** `test_assertion_loop_skips_when_the_voice_file_changed` (mutation: compare ids only); `test_assertion_loop_does_not_skip_when_the_hash_matches` (mutation: always skip). The check runs before any synthesis. `& $PY -m pytest tests\test_qwen_duration_bless_gating.py -q` is green.
- **Not in scope.** `_pt_file_sig` and the prompt cache in `main.py` (`:6918-6928`).

### G5. The duration module in its own pytest process

- **Depends on** the #5007 chain's PR being merged. Before starting, read that PR's diff: this task extends what it added, and the line numbers below are today's, before that merge. If the #5007 chain ended with a different mechanism than its briefs describe, stop and report.
- **What.** A third pytest process holding only `test_qwen_duration_golden.py`, so a bare run, an `--engine=qwen` run and a bless all execute the duration test in the same composition: alone.
- **Files.** `scripts/lib/golden-bless-pytest-args.ps1` (`Get-GoldenBlessPytestArgs` at `:37-52` stays unchanged; the functions #5038 and #5039 add are edited); `scripts/tests/golden-bless-pytest-args.Tests.ps1` (the cases at `:42-98` stay byte-identical; the `Rest` exact-argv cases #5038 adds change, deliberately, because `Rest` gains an element); `server/tts-sidecar/run-golden-tests.ps1` (header comment `:2-35` only, if #5039 left the invocation as one call to `Invoke-GoldenPytestSplit`); `scripts/run-golden-audio.mjs` (comments only: `scripts/tests/run-golden-audio.test.mjs:31-90` pins its source text); `CLAUDE.md` (the `npm run test:golden-audio` paragraph, `:349`: the sentence #5039 adds about two processes becomes three); `docs/release-notes-next.md`.
- **Contents.** `Get-GoldenSplitPytestArgs` returns a third array, `Duration`: the normal argv with the tests dir replaced by `<TestsDir>\test_qwen_duration_golden.py`. `Rest` gains `--ignore=<TestsDir>\test_qwen_duration_golden.py`. `Invoke-GoldenPytestSplit` runs `Rest`, `Instruct`, `Duration`, always all three. The exit code is `Merge-GoldenPytestExitCodes` applied twice (merge of the first two, then with the third); its two-parameter signature does not change. The caller's `-k` is still carried unchanged in every argv, so on a bare bless the `Duration` process carries `-k 'not qwen_duration'`, collects nothing and exits 5, which the merge ignores: invariant 1 holds without a new rule. `test_qwen_duration_record.py` (M-C3) stays in `Rest`, where it skips.
- **Acceptance** (Pester, in `golden-bless-pytest-args.Tests.ps1`): exact `Rest`, `Instruct` and `Duration` argv for a plain run, a bare bless, a caller `-k qwen` and the attached form `-kqwen`; the stub-Python case shows three invocations in order, and the third still happens when the first two exit 1; merged codes for (0,0,0), (0,0,1), (5,5,0), (5,5,5), (1,5,2). Mutations: leave the duration file out of `Rest`'s ignores; skip the third invocation when the second fails; return the third code unmerged. `npm run test:scripts` and `node --test scripts/tests/run-golden-audio.test.mjs` are green (launch detached and poll if either passes 30 s). `git diff` on `scripts/run-golden-audio.mjs` shows comment lines only.
- **Not in scope.** `Get-GoldenBlessPytestArgs` itself. The instruct golden. Any file under `server/tts-sidecar/tests/`. Running any golden pytest.

### G6. Several sessions per run. Only if the owner chose D1 option (b)

- **What.** M sessions per assert run, in the form Phase M selected: in-process reload blocks (outcome 3) or M processes spawned by the runner that append to a scratch file, with a final verdict step (outcome 4).
- **Files.** Reload blocks: `server/tts-sidecar/tests/golden/test_qwen_duration_golden.py` and `tests/test_qwen_duration_bless_gating.py`. Runner processes: also `scripts/lib/golden-bless-pytest-args.ps1` and its Pester file. Exact lines depend on G3 and G5 as merged.
- **Acceptance.** `test_assertion_loop_reloads_between_blocks` (the stub engine counts `unload()` calls; mutation: one block whatever M is), or the Pester equivalent for runner processes (mutation: spawn one). The pooled verdict receives M sessions and uses `1/M` in the session term (mutation: pass M = 1).
- **Not in scope.** Changing K or `z_max`.

### G7. GPU. Re-bless, set `pooled`, document, accept

- **What.** Re-bless on the box in the new format, hand-set `pooled` from "Phase M results", and bring every statement about this gate up to date.
- **Files.** `server/tts-sidecar/tests/golden/qwen-duration-baseline.json` (entries, `pooled`, `_comment`); the docstrings and comments in `test_qwen_duration_golden.py` that still say the tolerance is the speech-rate bound and "derived from an on-box N=10 spread measurement, not picked" (`:18-24`, `:194-206`, `:223-229`, `:296-300`); `measure_qwen_duration_spread.py`'s header (`:1-39`); `CLAUDE.md` (`:349`); `docs/release-notes-next.md` and, if the owner counts a test-tier change as shippable, `RELEASE_NOTES.md`; `docs/testing/onbox-acceptance-register.md`, its live view, and the row below; `docs/features/INDEX.md`.
- **On-box commands** (launch each detached and poll; same environment and idle-GPU rule as Phase M, run from the primary checkout or a worktree with `.venv` and `voices\` junctioned, because the npm script uses the checkout's own venv): bless with `npm run test:golden-audio -- --sidecar-only --engine=qwen --bless` (about 26 minutes per session at 10 draws per line, plus 8 if seeded); then the acceptance row's runs.
- **Acceptance.** The committed baseline is new-format and its `pooled` values equal "Phase M results"; `npm run check:onbox-register` is green; the register row is added with its ID taken from Group A's `next-id` marker at that time; the acceptance runs are recorded or the row stays owed.
- **Not in scope.** Changing `tolerance`. Any product code.

## Invariants to preserve

1. A bare `--bless` never re-records the Qwen duration baseline (`run-golden-audio.mjs:234-236`; `golden-bless-pytest-args.ps1:48-50`).
2. A bless never writes a threshold. Today that is `tolerance` (`test_qwen_duration_golden.py:261-264`); it extends to `pooled`.
3. Only the first synthesis of a run may skip; any later failure is a failure (`prereq.py:80-95`; `test_qwen_duration_golden.py:144-147`).
4. A baseline that does not apply to this box skips; it does not fail (`test_qwen_duration_golden.py:93-101`, `:123-133`).
5. `compare.py` and `duration_stats.py` import only the standard library, so the gate logic runs in the fast tier (`compare.py:4-8`).
6. The golden tier stays out of `test:all` and `verify`, and nothing in it loads a model under `-m "not golden"` (`run-tests.ps1:52-56`).
7. No exact-equality determinism check fails the run on Qwen output (`test_qwen_duration_golden.py:282-304`). The seeded exact match can only turn a run green early; a mismatch falls through to the statistic.
8. The recorder never writes a baseline, and a recording run never has `GOLDEN_BLESS` set.

## Architectural impact

- **New seams:** `duration_stats.py` (pure); the session recorder and its JSONL; the baseline's `draws`, `pooled` and provenance fields; a third pytest process in the runner.
- **Migration:** the committed baseline is re-blessed in G7. An old-format file skips until then, so between G3 merging and G7 the duration gate is off; G3 and G7 should land in the same PR. `spread-report.json` stays as the historical record of session A.
- **Reversibility:** all test-tier. Reverting the test file and baseline restores today's gate. No product code, config key or API changes.

## Test plan

### Automated coverage

Listed per task above. All of it is GPU-free: `tests/golden/test_duration_stats.py` (new), `tests/golden/test_measure_qwen_duration_spread.py`, `tests/test_qwen_duration_record_gating.py` (new), `tests/test_qwen_duration_bless_gating.py`, `scripts/tests/golden-bless-pytest-args.Tests.ps1`. Not covered by automation: that the real engine's distribution matches the recorded one. That is the on-box row.

### On-box acceptance row (text for Phase G's shipping PR; take the ID from Group A's `next-id` marker then)

> **A-next · The Qwen duration golden gate catches a 20% speech-rate change and stays green when nothing changed ([#2742](https://github.com/dudarenok-maker/Castwright/issues/2742)) · single GPU card, real Qwen 0.6B-Base, the designed voice the baseline was blessed against**
>
> The automated tests prove the comparison arithmetic on recorded draws and on a stub engine. They cannot show that a fresh run on the real model lands inside the recorded distribution, which is what the false-red rate depends on.
>
> - **Setup.** The box and card named in the baseline's `metadata`, the voice whose `.pt` hash matches it, an idle GPU, the baseline blessed by task G7.
> - **Nothing changed, so green.** Run `npm run test:golden-audio -- --sidecar-only --engine=qwen` ten times, each a fresh process, across at least three boots and two days. Observe: all ten pass. Unseeded gate: record each run's printed `L` and z; their standard deviation should sit between 0.5 and 1.7, and no |z| reaches 3. Seeded gate: record that each run printed the exact-match line. One red in ten means the variance model is wrong: record the run and reopen the measurement, do not widen `z_max`.
> - **Bare run agrees.** Run `npm run test:golden-audio -- --sidecar-only` twice. Observe: the duration test runs in its own pytest process and its result is inside the range seen above.
> - **A changed voice file skips.** Copy the voice's `.pt` aside, re-design the voice under the same id, run the gate. Observe: SKIP naming the changed voice file, no failure. Restore the file.
> - **Cost.** Record the wall time of one assert run and one bless. The assert run should be about 8 minutes.
>
> *Needs:* the GPU box with the Qwen 0.6B-Base weights and the blessed designed voice. *Criteria:* #2742 and this row. Clears when each bullet is recorded with its printed figures.

The positive control (a real 20% regression) cannot be staged on the box without a product seam. It is covered by `test_recorded_sessions_replay` on the committed real sessions.

## Assumptions not verified

None of these is verified in code or in a recorded measurement unless stated. The ones Phase M tests say so.

1. **Session A's oddness has a cause.** The plan treats "standalone script against pytest" as a candidate. The reviewer's harness for session C is not recorded, so the pattern rests on three points. M2 against M4 tests it.
2. **Sessions B and B2 are independent sessions.** They are two bless runs on the same day; nothing records what else differed.
3. **The voice `.pt` did not change between the four recorded sessions.** No hash was recorded. Phase M records it in every session.
4. **Durations do not depend on the card.** All four sessions are on the RTX 5070 Ti. M7 tests it; decision D2.
5. **Normal approximation.** Durations are quantised to 0.08 s and the per-line samples are 3 to 10 draws; every power figure above is approximate, and the tails that set false-red rates are the least reliable part.
6. **Lines are independent within a session and draws are independent within a line.** If lines correlate beyond the common offset, the pooled standard error is understated. M2 to M5 measure both.
7. **Within-session CV is stable.** One recorded counter-example exists (9.3% against 5.1% on `narrator-plain`). The plan pools CV over sessions and assumes that is enough.
8. **`s` is a property of the box that stays put.** Phase M estimates it from three or four sessions per condition over two days; the interval will still be wide.
9. **Seeding works.** Whether `qwen-tts` draws from the torch global generators, and whether a seeded forward is reproducible under fp16 and TF32, is unknown. I recall that torch's default generators start from a fixed seed in every process; if so, unseeded runs with an identical call sequence may already repeat. That is from memory, not verified. M1 and M6 test it.
10. **An in-process reload is a "session".** M3 tests it.
11. **154 s per pass.** One card, one day, and slow for this model (about 7 s of wall per second of audio); a contended card would explain it. Model load time is unrecorded. M-B0 measures both, and the 8-minute budget for K = 3 depends on them.
12. **A real regression is uniform across lines.** A change confined to one text class (numbers, quotations) moves `L` by a fifth of its size and relies on the per-line band, which stays as weak as today for that line.
13. **Process composition affects token counts.** #5007 measured wall time only. M5 against M4 tests it.
14. **The #5007 chain merges in the shape its briefs describe.** Read on 2026-12-04 from #5038, #5039 and #5040: two helpers and an invoker in `scripts/lib/golden-bless-pytest-args.ps1`, a two-way split by file path, `run-golden-tests.ps1` reduced to one call. The earlier draft assumed a reusable "isolated list"; there is none, and G5 is written against the real shape. Still an assumption: the chain was open and unmerged when this was written, so the code G5 edits does not exist on `main` yet, and its line numbers cannot be cited. A verify failure there could change the shape.
15. **`-k qwen` ordering.** With `GOLDEN_QWEN_VOICE` set, `test_qwen_sanity` (`test_cross_engine_sanity.py:127`) runs in the same process before the duration test. G5 removes this: the duration module runs alone.
16. **The voice lives where this plan says.** `C:\AudiobookWorkspace\voices\qwen\cw_gpu_17b.pt` exists on 2026-12-04. Whether it is the same file the baseline was blessed against on 2026-08-28 is not known (assumption 3).
17. **The eGPU can be attached for the measurement.** On 2026-12-04 `nvidia-smi` showed only the RTX 4070 Laptop. Every on-box step except M-B8 needs the RTX 5070 Ti.
18. **An agent can honour "a later day, after a reboot".** M-B6 checks it from the recorder's boot time and blocks otherwise; someone has to reboot the box.

## Out of scope

- The instruct golden's own process split and its `rtf_max` bless refusal: #5007 and its chain (#5038 to #5041).
- Why a loaded Whisper slows the Qwen forward: #5007.
- Whisper content checks for Qwen lines (#1994 scoped this gate to duration only, `test_qwen_duration_golden.py:7-9`).
- Changing or extending `qwen-duration-fixture.json` (design I).
- Line-against-line contrast diagnostics (design D's residue).
- Any product change: seeding or generation arguments in `QwenEngine`, a speech-rate knob, a chapter-level duration monitor.
- Kokoro and Coqui goldens.
- Running any of this in CI: the golden tier stays opt-in and local.

## Ship notes

(Filled in when status flips to `stable`.)
