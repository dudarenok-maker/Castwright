---
status: draft
shipped: null
owner: null
---

# Qwen duration golden gate: statistical power (#2742)

> Status: draft (design only; no code in this plan's PR)
> Key files: `server/tts-sidecar/tests/golden/test_qwen_duration_golden.py`, `server/tts-sidecar/tests/golden/compare.py`, `server/tts-sidecar/tests/golden/measure_qwen_duration_spread.py`, `server/tts-sidecar/tests/golden/qwen-duration-baseline.json`, `server/tts-sidecar/run-golden-tests.ps1`, `scripts/run-golden-audio.mjs`
> URL surface: none (opt-in test tier, `npm run test:golden-audio`)
> OpenAPI ops: none
> Issue: [#2742](https://github.com/dudarenok-maker/Castwright/issues/2742). Source measurements: PR [#2739](https://github.com/dudarenok-maker/Castwright/pull/2739) review passes 1 to 3. Related: [#5007](https://github.com/dudarenok-maker/Castwright/issues/5007).

All `file:line` citations are against `origin/main` at `8d6cd98d`.

## Benefit / Rationale

- **User:** n/a directly. Indirectly: Qwen renders every book, and "the narration sounds rushed" (#1994's trigger) is a regression no other automated gate can see.
- **Technical:** the gate goes from catching a uniform 15% speech-rate change about 1 run in 9 to catching it at least 4 runs in 5, at a false-red rate that is derived from recorded data instead of being session-dependent and unknown.
- **Architectural:** the baseline stops being five bare means and becomes the recorded draws plus their provenance, so the threshold is computed from the data it guards and a re-bless cannot silently change what the gate can detect.

## What the gate can and cannot detect today

### What the code does

- One synthesis per fixture line per run. Line 0 goes through `synthesise_or_skip`, the rest call `engine.synthesize` directly (`test_qwen_duration_golden.py:136-147`).
- Each line is judged alone: `compare_to_baseline(measured, base, tol=tol)` (`test_qwen_duration_golden.py:169-171`), which is `abs(actual - expected) / abs(expected) <= tol` on `sample_count` (`compare.py:117-122`, `:139-146`).
- `tol` is read from the baseline (`test_qwen_duration_golden.py:84`) and is `0.3` (`qwen-duration-baseline.json:3`).
- The reference is the mean of `BLESS_REPS = 5` draws per line after one discarded warm-up (`test_qwen_duration_golden.py:207`, `:241`, `:247-259`). Only the mean is written. The five draws, their spread and the session they came from are not recorded (`:254-259`).
- There is no seed and no generation argument anywhere on the path: the forward is `model.generate_voice_clone(text=[text], language=[lang], voice_clone_prompt=prompt)` (`main.py:8760-8762`), and `main.py` contains no `manual_seed` call.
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

- **Bless and assert run in different process compositions.** The runner makes one pytest invocation over the whole `tests/golden` directory (`run-golden-tests.ps1:153`, `:162`; `scripts/lib/golden-bless-pytest-args.ps1:47`). A Qwen duration bless can only happen under an explicit `-k` (`run-golden-audio.mjs:234-236`; `golden-bless-pytest-args.ps1:48-50`), so it runs with only Qwen tests selected. A bare assert run selects everything, so the duration test runs after the Kokoro goldens, the Whisper content check and the 1.7B instruct golden in the same process (modules collect in name order: `test_cross_engine_sanity`, `test_golden_regression`, `test_instruct_golden`, `test_qwen_duration_golden`).
- **The tolerance was measured in a third composition.** `measure_qwen_duration_spread.py` is a plain script that imports `main` and runs outside pytest (`:152-173`).
- **The voice is pinned by id only.** The mismatch check compares `entries[*].voice` to the resolved id (`test_qwen_duration_golden.py:123-126`). A voice re-designed under the same id changes the `.pt` and the whole duration distribution, and the gate would compare across it without noticing. The engine already has a file signature helper for the prompt cache (`main.py:8242`).
- **A model load can differ in state.** The engine carries a guard for a load that silently produces near-empty audio and is cleared by reloading (`main.py:8716-8724`). That is a documented case of load-to-load variation in this model on this box. It is a reason to treat "one model load" as a possible unit of variation; it is not evidence that speech rate varies by load.

### #5007

#5007 measured that a Whisper engine loaded in the same pytest process makes the instruct passage 20 to 30% slower per step. That is wall time. This gate measures decoded length, which does not depend on wall time, so #5007's finding does not transfer directly. What transfers is the mechanism: process composition changes how the Qwen forward runs, and the duration test's composition differs between bless and assert as described above. Whether composition moves token counts is one of the measurements below.

A separate chain is splitting the instruct golden into its own pytest process. This plan does not redesign that. Task 7 below edits the same lines of `run-golden-tests.ps1` and must land after that split and reuse its mechanism.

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

- With no drift this reaches the 15% target at K = 1, the same synth cost as today. Pooling the five lines is worth more than K = 5 on design A.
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
- Not known: whether `qwen-tts` samples from the torch global generators, and whether the forward is deterministic under a seed given fp16 autocast, TF32 (`main.py:547-549`) and the attention implementation. Measurement M1 answers both. Seeding before each call also makes the result independent of how many random numbers earlier tests consumed.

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

Rejected. The plain synth path has no generation-argument seam (`main.py:8760-8762`), so it needs product code, and it would test a decode mode production never uses: a regression in the sampling defaults, which is one way speech rate can move, would be invisible.

### I. More fixture lines instead of more draws

Ten lines at K = 1 cost and gain about the same as five lines at K = 2, and add text variety. Not taken here because it invalidates the only recorded spread data. Out of scope; see below.

## Measurement first

The drift is not characterised, and it selects the design. Nothing below needs new product code; it needs the recording tool from task 1.

Every session record carries: a label for the condition, a UTC timestamp, the device name and `QWEN_DEVICE`, driver version, `qwen-tts` and torch versions, the resolved attention implementation (logged at `main.py:7003`), the voice id and the SHA-256 of its `.pt`, the seed or `null`, the block index within the process, and per line the ordered list of `sample_count`s with each call's index in the process.

| id | what to record | sessions | draws | wall (approx.) |
|---|---|---|---|---|
| M1 | Seed reproducibility: same seed list, two fresh processes | 2 | 5 lines x 3 seeds | 2 x 8 min |
| M2 | Unseeded, standalone script, fresh process each | 4 | 5 lines x 4 | 4 x 10.5 min |
| M3 | Unseeded, one process, Base unloaded and reloaded between blocks | 1 process, 4 blocks | 5 lines x 4 per block | 42 min + reloads |
| M4 | Unseeded, under pytest with only the duration module selected | 3 | 5 lines x 4 | 3 x 10.5 min |
| M5 | Unseeded, under pytest after the Kokoro, Whisper and instruct goldens in the same process | 3 | 5 lines x 4 | 3 x 10.5 min + those goldens |
| M6 | If M1 reproduces: seeded, fresh process each | 4 | 5 lines x 3 seeds | 4 x 8 min |
| M7 | Optional, 2-card boot only: M2 on the other card | 2 | 5 lines x 4 | 2 x 10.5 min |

About 3.5 hours of GPU time without M7. Spread the M2 and M4 sessions over at least two boots and two days, since all four recorded sessions come from one day.

From the records compute, with the pure helper from task 1: per-line within-session CV pooled over sessions; the between-session standard deviation `s` of the common offset with its interval; `s` separately for M2, M3, M4, M5 and M6; the difference in mean offset between conditions (script against pytest, alone against after-other-goldens); lag-1 autocorrelation of draws within a session; and the correlation between lines within a session.

### Which result selects which design

The statistic and the baseline format are the same in every outcome (see the recommended path). The measurement sets the parameters and decides whether tasks 6 and 8 are needed.

| outcome | evidence | selected |
|---|---|---|
| 1. Seed fixes it | M1 sample counts identical across the two processes, and M6's `s` is zero (identical) | E + B: seeded, K = 3 seeds per line, one session. Task 8 not needed. |
| 2. Composition explains it | M1 not identical, but `s` within each of M2, M4, M5 is under 2% and the conditions differ from each other | B in an isolated process, K from the table at the measured `s`. Task 8 not needed. |
| 3. Per-load effect | `s` is 2% or more within M2 and M4, and M3's between-block `s` matches it | B + F with in-process reload blocks. |
| 4. Per-process effect | `s` is 2% or more within M2 and M4, and M3's between-block `s` is near zero | B + F with the runner spawning M processes. |
| 5. Unbounded | `s` above about 10% with no condition explaining it | Stop. The gate cannot reach 20% inside any reasonable budget; owner decision 3. |

The 2% line is where `s` stops mattering: at `s` = 2% and K = 3 the detectable change is about 14%.

## Recommended path

**Build design B on a baseline that records its own draws and sessions, isolate the process (G), seed if M1 says seeding works (E), and let the measured `s` set K and the session count M (F with M = 1 as the default).** One statistic, one baseline format, one code path; the measurement fills in numbers, not architecture.

- **Statistic.** `L` = mean over lines of `ln(mean of fresh draws / mean of blessed draws)`. Variance of `L` = `s^2 * (1/S_b + 1/M)` + `(1/25) * sum over lines of CV_i^2 * (1/n_fresh_i + 1/n_bless_i)`. Red when `|L| > z_max * sqrt(variance)`. `CV_i` comes from the baseline's stored draws, pooled within session, with a floor of one frame over the line's mean so that a small sample of identical draws cannot produce a zero standard error.
- **Per-line gross band.** `tolerance` (0.30) stays, applied to each line's fresh mean, as the net for a single-line fault. It is no longer the speech-rate gate.
- **Baseline format.** Each entry keeps `sample_count` and `duration_sec` as the mean, and gains `draws`: a list of sessions, each a list of `sample_count`s. A top-level `pooled` block holds `z_max`, `sigma_session`, `assert_reps` (K), `assert_sessions` (M) and the seed list or `null`. `metadata` gains the voice `.pt` SHA-256, device name, attention implementation and session count. `pooled` is hand-set from the measurement and never written by a bless, the same rule `tolerance` follows today (`test_qwen_duration_golden.py:261-264`).
- **Bless and assert counts are separate.** A bless is rare and an assert is routine, so the bless takes more draws per line (10 per session) than the assert's K.
- **Defaults until measured.** `z_max` 3.0, K 3, M 1.
- **An old-format baseline** (no `draws`) skips with a re-bless message, the same class as the existing unblessed skip (`test_qwen_duration_golden.py:93-101`).

## Task breakdown

Each task is one commit. Tasks marked GPU need the box with Qwen 0.6B-Base and the designed voice; the rest run in the fast `test:sidecar` tier, which already collects unmarked files under `tests/golden` (`run-tests.ps1:52-56`).

1. **Session recorder and variance helper.** Add a pure, stdlib-only `tests/golden/duration_stats.py` with `variance_components(sessions)` (pooled per-line CV, common offsets, `s`, autocorrelation). Extend `measure_qwen_duration_spread.py` with `--label`, `--seed`, `--reload-blocks` and an append-only JSONL output carrying the provenance listed above.
   - Test: `tests/golden/test_duration_stats.py::test_variance_components_separates_session_from_within`, on synthetic sessions with a known injected offset.
   - Mutation that must turn it red: return the total variance as the between-session figure (skip subtracting the sampling term).
   - Second test: `test_measure_qwen_duration_spread.py::test_session_record_carries_provenance` with a stub engine; mutation: drop the voice hash from the record.
2. **GPU. Run M1 to M6 (M7 if available).** Commit the raw JSONL under `server/tts-sidecar/tests/golden/duration-sessions/` and a results note at `docs/testing/qwen-duration-drift-measurement.md` naming the outcome row. Update this plan's parameters. No test; the acceptance is the committed records and the named outcome.
3. **Pooled statistic.** Add `pooled_log_ratio(fresh, baseline)` and `pooled_verdict(...)` to `duration_stats.py`.
   - Tests in `test_duration_stats.py`: `test_uniform_15pct_shift_is_red_at_k3`, `test_no_shift_is_green`, `test_session_term_widens_the_threshold`, `test_zero_spread_uses_the_frame_floor`, `test_slowdown_is_red_too`.
   - Mutations: average the ratios without the log; drop the `1/n_bless` term; drop the session term; remove the frame floor; drop `abs()` (red only on one direction).
   - Replay test on real data, `test_recorded_sessions_replay`: each recorded session judged against a baseline built from the others is green; the same session with every count scaled by 0.85 is red in at least 80% of cases. Mutation: scale by 1.0 in the red half.
4. **Baseline format and bless.** `_bless` records `draws`, the voice hash and provenance, takes 10 draws per line, and leaves `tolerance` and `pooled` untouched.
   - Tests in `tests/test_qwen_duration_bless_gating.py`: `test_bless_records_every_draw`, `test_bless_never_touches_pooled`, plus the existing `test_bless_averages_across_reps` and `test_bless_tolerance_never_touched` kept green.
   - Mutations: store only the mean; write `pooled.sigma_session` from the bless.
5. **Assert loop.** K draws per line (seeded when `pooled.seeds` is set), per-line band on the mean, pooled verdict, and a failure message with `L`, its z, and the per-line table. Old-format baseline skips.
   - Tests in `tests/test_qwen_duration_bless_gating.py` with a stub engine: `test_assertion_loop_takes_k_draws_per_line`, `test_assertion_loop_is_red_on_a_uniform_shift_inside_the_per_line_band` (every line 15% short: per-line band green, pooled red), `test_assertion_loop_is_red_on_one_truncated_line`, `test_assertion_loop_skips_an_old_format_baseline`. The existing warm-up and voice-mismatch tests stay green.
   - Mutations: use only the first of the K draws; skip the pooled verdict; skip the per-line band.
6. **Pin the voice artifact.** Skip when the resolved voice's `.pt` hash differs from the blessed one, the same class as the id mismatch.
   - Test: `test_assertion_loop_skips_when_the_voice_file_changed`. Mutation: compare ids only.
7. **Own pytest process.** After the instruct-golden split from the #5007 chain lands, add the duration module to the runner's isolated list so a bare run, an `--engine=qwen` run and a bless all execute it alone. The bare-bless exclusion and the caller `-k` rules stay as they are (`golden-bless-pytest-args.ps1:44-52`).
   - Tests: a case in `scripts/tests/golden-bless-pytest-args.Tests.ps1` on the argument helper (the main invocation deselects the duration module; the isolated one selects only it), and one in `scripts/tests/run-golden-audio.test.mjs` that the summary reports a failure of the isolated invocation.
   - Mutation: leave the duration module in the main invocation.
8. **Only for outcome 3 or 4. Several sessions per run.** Reload blocks in-process (outcome 3) or M runner-spawned processes appending to a scratch file with a final verdict step (outcome 4); bless appends a session under an explicit environment flag.
   - Tests: `test_assertion_loop_reloads_between_blocks` (stub engine counts unloads) or the runner equivalent; `test_bless_append_adds_a_session_and_keeps_the_others`. Mutations: one block regardless of M; overwrite on append.
9. **GPU. Re-bless, set `pooled`, accept.** Re-bless on the box, hand-set `pooled` from task 2, run the acceptance below, and update the baseline `_comment`, the `npm run test:golden-audio` paragraph in `CLAUDE.md`, the module docstrings that still say "derived from a measured distribution, not picked" (`test_qwen_duration_golden.py:18-24`, `:194-206`, `:223-229`, `:296-300`), both release-notes files and the on-box register row.

## Invariants to preserve

1. A bare `--bless` never re-records the Qwen duration baseline (`run-golden-audio.mjs:234-236`; `golden-bless-pytest-args.ps1:48-50`).
2. A bless never writes a threshold. Today that is `tolerance` (`test_qwen_duration_golden.py:261-264`); it extends to `pooled`.
3. Only the first synthesis of a run may skip; any later failure is a failure (`prereq.py:80-95`; `test_qwen_duration_golden.py:144-147`).
4. A baseline that does not apply to this box skips; it does not fail (`test_qwen_duration_golden.py:93-101`, `:123-133`).
5. `compare.py` and the new `duration_stats.py` import only the standard library, so the gate logic runs in the fast tier (`compare.py:4-8`).
6. The golden tier stays out of `test:all` and `verify`, and nothing in it loads a model under `-m "not golden"` (`run-tests.ps1:52-56`).
7. No exact-equality determinism check on unseeded Qwen output (`test_qwen_duration_golden.py:282-304`). A seeded exact-match check is informational only and never fails the run.

## Architectural impact

- **New seams:** `duration_stats.py` (pure); the baseline's `draws`, `pooled` and provenance fields; an isolated pytest invocation in the runner.
- **Migration:** the committed baseline is re-blessed in task 9. An old-format file skips until then. `spread-report.json` stays as the historical record of session A.
- **Reversibility:** all test-tier. Reverting the test file and baseline restores today's gate. No product code, config key or API changes.

## Test plan

### Automated coverage

Listed per task above. All of it is GPU-free: `tests/golden/test_duration_stats.py` (new), `tests/golden/test_measure_qwen_duration_spread.py`, `tests/test_qwen_duration_bless_gating.py`, `scripts/tests/golden-bless-pytest-args.Tests.ps1`, `scripts/tests/run-golden-audio.test.mjs`. Not covered by automation: that the real engine's distribution matches the recorded one. That is the on-box row.

### On-box acceptance row (text for the shipping PR; take the ID from Group A's `next-id` marker then)

> **A-next · The Qwen duration golden gate catches a 15% speech-rate change and stays green when nothing changed ([#2742](https://github.com/dudarenok-maker/Castwright/issues/2742)) · single GPU card, real Qwen 0.6B-Base, the designed voice the baseline was blessed against**
>
> The automated tests prove the comparison arithmetic on recorded draws and on a stub engine. They cannot show that a fresh run on the real model lands inside the recorded distribution, which is what the false-red rate depends on.
>
> - **Setup.** The box and card named in the baseline's `metadata`, the voice whose `.pt` hash matches it, an idle GPU, the baseline blessed by task 9.
> - **Nothing changed, so green.** Run `npm run test:golden-audio -- --sidecar-only --engine=qwen` ten times, each a fresh process, across at least three boots and two days. Observe: all ten pass. Record each run's printed `L` and z. Their standard deviation should sit between 0.5 and 1.7, and no |z| reaches 3. One red in ten means the variance model is wrong: record the run and reopen the measurement, do not widen `z_max`.
> - **Bare run agrees.** Run `npm run test:golden-audio -- --sidecar-only` twice. Observe: the duration test runs in its own pytest invocation and its z is inside the range seen above.
> - **A changed voice file skips.** Copy the voice's `.pt` aside, re-design the voice under the same id, run the gate. Observe: SKIP naming the changed voice file, no failure. Restore the file.
> - **Cost.** Record the wall time of one assert run and one bless.
>
> *Needs:* the GPU box with the Qwen 0.6B-Base weights and the blessed designed voice. *Criteria:* #2742 and this row. Clears when each bullet is recorded with its printed figures.

The positive control (a real 15% regression) cannot be staged on the box without a product seam. It is covered by `test_recorded_sessions_replay` on the committed real sessions.

## Assumptions not verified, and places where two outcomes are defensible

Assumptions (none is verified in code or in a recorded measurement unless stated):

1. **Session A's oddness has a cause.** The plan treats "standalone script against pytest" as a candidate. The reviewer's harness for session C is not recorded, so the pattern rests on three points.
2. **Sessions B and B2 are independent sessions.** They are two bless runs on the same day; nothing records what else differed.
3. **The voice `.pt` did not change between the four sessions.** No hash was recorded.
4. **Durations do not depend on the card.** All four sessions are on the RTX 5070 Ti. The 8 GB card is unmeasured (M7).
5. **Normal approximation.** Durations are quantised to 0.08 s and the per-line samples are 3 to 10 draws; every power figure above is approximate, and the tails that set false-red rates are the least reliable part.
6. **Lines are independent within a session and draws are independent within a line.** If lines correlate beyond the common offset, the pooled standard error is understated. M2 to M5 measure both.
7. **Within-session CV is stable.** One recorded counter-example exists (9.3% against 5.1% on `narrator-plain`). The plan pools CV over sessions and assumes that is enough.
8. **`s` is a property of the box that stays put.** Estimated from four sessions on one day; the interval is 3.5% to 23%.
9. **Seeding works.** Whether `qwen-tts` draws from the torch global generators, and whether a seeded forward is reproducible under fp16 and TF32, is unknown. I recall that torch's default generators start from a fixed seed in every process; if so, unseeded runs with an identical call sequence may already repeat. That is from memory, not verified, and M1 tests it.
10. **An in-process reload is a "session".** M3 tests it.
11. **154 s per pass.** One card, one day, and slow for this model (about 7 s of wall per second of audio); a contended card would explain it. Reload time is unrecorded.
12. **A real regression is uniform across lines.** A change confined to one text class (numbers, quotations) moves `L` by a fifth of its size and relies on the per-line band, which stays as weak as today for that line.
13. **Process composition affects token counts.** #5007 measured wall time only.
14. **The #5007 chain's split lands first and leaves a mechanism task 7 can reuse.** I could not find that chain's ticket numbers; #5007 itself names the split only as an untested direction.
15. **`-k qwen` ordering.** With `GOLDEN_QWEN_VOICE` set, `test_qwen_sanity` (`test_cross_engine_sanity.py:127`) runs in the same process before the duration test. Assumed harmless once the module is isolated.

Two defensible outcomes:

- **Target and budget** (15% within about 13 minutes, or 20% within about 8). Owner decision 1.
- **z = 3 or z = 2.58.** A 0.27% or 1% nominal false-red rate; the looser one buys about one point of detectable effect. Owner decision 2.
- **What to do if the session effect is real** (pay for several sessions per run, accept a weaker gate, or make it advisory). Owner decision 3.
- **Seeded gate.** It makes the unchanged case exact, but the gate then exercises fixed trajectories, and a benign library bump turns every seeded draw into a fresh one at once. Owner decision 4.
- **Keep the per-line band at 0.30, or drop it.** Kept here: it is the only net for a single-line fault. Dropping it removes the remaining source of drift-driven false reds.
- **Old-format baseline: skip or fall back to the old check.** Skip chosen, so there is one comparison in the code.
- **Per-card baselines.** If M7 shows a card effect: skip on the other card, or bless per card. Owner decision 5.
- **Isolation regardless of M5.** Task 7 is in the path even if composition turns out not to move durations, on the argument that the two ends of a comparison should be produced the same way. Dropping it when M5 shows no effect is defensible and saves a conflict with the #5007 chain.
- **Bless size.** 10 draws per line costs 26 minutes per bless session; 5 keeps today's 13 and costs about half a point of detectable effect at K = 3.

## Out of scope

- The instruct golden's own process split and its `rtf_max` bless refusal: #5007 and its chain.
- Why a loaded Whisper slows the Qwen forward: #5007.
- Whisper content checks for Qwen lines (#1994 scoped this gate to duration only, `test_qwen_duration_golden.py:7-9`).
- Changing or extending `qwen-duration-fixture.json` (design I).
- Line-against-line contrast diagnostics (design D's residue).
- Any product change: seeding or generation arguments in `QwenEngine`, a speech-rate knob, a chapter-level duration monitor.
- Kokoro and Coqui goldens.
- Running any of this in CI: the golden tier stays opt-in and local.

## Ship notes

(Filled in when status flips to `stable`.)
