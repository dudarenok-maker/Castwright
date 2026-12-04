# Flaky-test register

Tests quarantined out of the gating suites into the non-gating lane
(`npm run test:quarantine`), or still gating and tracked here as known-flaky
pending that move. A row here is a debt: the test does not gate releases
once quarantined, until it is rewritten deterministically and graduated
back.
Empty register = done. See the rewrite playbook in
`docs/superpowers/specs/2026-06-17-flaky-test-release-hardening-design.md`.

**Quarantined column convention.** The "Quarantined" cell must be one of:
- Starts with "Quarantined" (e.g., `Quarantined`, `Quarantined (2026-08-01)`, `Quarantined — routes through ...`)
- Bare YYYY-MM-DD date (e.g., `2026-08-01`)
- Starts with "Not quarantined" (e.g., `Not quarantined — still gates`)
Any other value will cause `npm run quarantine:health` to report a parse failure.

**Lane health (ops-32).** A row here being "quarantined, not gating" says
nothing about whether the test is actually flaky vs. permanently broken — a
single run can't tell those apart. `.github/workflows/quarantine-health.yml`
(`workflow_dispatch` + a weekly cron) runs `npm run quarantine:health`, which
re-runs each **vitest** (frontend/server) quarantined test several times and
reports, in the run's job summary, whether it's intermittent (genuinely
flaky — this register's framing holds), never-passes (broken — the row is
likely lying, e.g. #1854), not-found (stale row), or unknown (the runner
itself crashed/timed out too often to render a verdict — not a verdict about
the test). A Playwright (`e2e/**`) row is reported as not-covered — this
runner only exercises the vitest quarantine lane, not
`npm run test:e2e:quarantine` — check those manually. The job runs as a
matrix on `ubuntu-latest` and `windows-latest` (#4244): each leg writes its own
report naming its OS, and verdicts are never combined across OSes. A row is a
graduation candidate only when **every** leg reports `always-passes`; for a row
whose symptom is OS-specific, that OS's leg is the evidence that counts. For a
row whose symptom is load-dependent (#4244) the leg's report must also say
`Load:` ... `LOADED verdict`: the Windows leg runs the quarantined files
alongside a full `npm run test:server` (`QUARANTINE_HEALTH_LOAD=server-suite`), spaced across one pass of it,
while a report saying `Load: none` is an ISOLATED verdict and does not count.
`release.yml`'s `quarantine-lane` runs once, pass/fail, Ubuntu-only, and is not
graduation evidence. Non-blocking by design;
it never gates a merge.

| Test | File | Class | Symptom | Tracking issue | Quarantined |
|------|------|-------|---------|----------------|-------------|
| #1981 — a stale cast PUT does not erase a concurrently /assign-planted voice | `server/src/routes/book-state-preserve-voices.test.ts` | intermittent under full-suite box contention | Fails intermittently in a full `test:server` run under box contention; passes 7/7 in isolation. Observed 2026-08-07: `1 failed / 6741 passed`, `[fail] test:server (exit 1, took 746.6s)`. | #2226 | Not quarantined — still gates |
| #3917 — C3: collectProcessSnapshot returns real, plausibly-shaped rows from a real Win32_Process query | `scripts/tests/reap-stale-batteries.test.mjs` | host-unresponsive skip (not a flake of the test) | On a host too loaded to answer, the real `Get-CimInstance Win32_Process` query times out (two 15s attempts, 31.9s). A one-row control spawn is timed on every run; a timed-out full query always reruns the collector whatever the control measured (two 120s attempts, up to 240s; a sub-5s control was measured at 2367ms on a loaded runner, so a fast-control fail-at-once branch was removed, #4005) and asserts rows, FAILS if the attempt that succeeded took more than 15s, the census's own per-attempt production bound (CI measured healthy full queries at 1.7-8.4s (9 green Windows runs) against 350-750ms controls, so the slowdown is specific to the query and a control-relative ratio false-reds; a query over 15s is the case where production's census returns [] and the reaper never reaps), and skips only when the control itself failed or timed out AND the rerun also timed out; a control that answered with both rerun attempts timing out FAILS. The one-row control is logged as a diagnostic and drives only the skip path. Residual: a hang on a host whose control also fails or times out still skips; and a census whose succeeding attempt takes more than 15s fails whatever the control measured, including on a loaded or unresponsive host (by design, owner decision on PR #4012), so a load profile like #4005's can still red it that way. Observed on Windows in Castwright#3917. | #3917 | Not quarantined — still gates; skips only when the host is shown unresponsive |
| #4078 — the subset job finalise snapshot behaves identically on an EPERM | `server/src/routes/analysis.persist-lock-timeout.test.ts` | intermittent under full-suite box contention | Failed its first attempt and passed on retry inside a full `npm run test:server` run; seen only as a `[retry-hazard]` warning (vitest `retry:1` absorbs it). Observed once, 2026-11-10, in the plan 291 Task 25 fix-round-1 run (`task-25-r1-full-server.log`). Not reproduced: 31/31 alone at `--retry=0`, and 5/5 runs at `--retry=0` alongside a full `test:server` (2026-11-10, Task 25 fix round 2). Triaged per #2028 against that round's roll and ledger changes; no defect found. | #4078 | Not quarantined — still gates |
| `check-register-citations`: `CLI: with --strict, Check C's exploratory half runs and prints under its own opt-in label, still non-fatal` | `scripts/tests/check-register-citations.test.mjs` | intermittent under local box load | Fails only when the local `test:hooks` run is under load; passes alone and on CI's Windows `test:hooks` leg. Observed on PR #4901 (branch `fix/server-4225-per-segment-tier-stamp`), which touches nothing under `scripts/`. Observed under local load, passing alone and on CI. | #4983 | Not quarantined — still gates |
| `check-register-citations`: `checkConflictingSubjects: fires (wrongId, FATAL) when a heading pairs an existing ID with the wrong subject` | `scripts/tests/check-register-citations.test.mjs` | intermittent under local box load | Fails only when the local `test:hooks` run is under load; passes alone and on CI's Windows `test:hooks` leg. Observed on PR #4901 (branch `fix/server-4225-per-segment-tier-stamp`), which touches nothing under `scripts/`. Observed under local load, passing alone and on CI. | #4983 | Not quarantined — still gates |
| `no-inplace-tracked-rewrite` | `scripts/tests/no-inplace-tracked-rewrite.test.mjs` | intermittent under local box load | Fails only when the local `test:hooks` run is under load; passes alone and on CI's Windows `test:hooks` leg. Observed on PR #4901 (branch `fix/server-4225-per-segment-tier-stamp`), which touches nothing under `scripts/`. Observed under local load, passing alone and on CI. | #4983 | Not quarantined — still gates |
| `paragraph-degradation-scan`: "a child that hard-exits without reporting is unparsed with its exit code" | `scripts/tests/paragraph-degradation-scan.inner.test.mts` | intermittent under local box load | Fails only when the local `test:hooks` run is under load; passes alone and on CI's Windows `test:hooks` leg. Observed on PR #4901 (branch `fix/server-4225-per-segment-tier-stamp`), which touches nothing under `scripts/`. Observed under local load, passing alone and on CI. | #4983 | Not quarantined — still gates |
| `verify-cache.low-concurrency-step-budget`: the per-step budget IS widened under LOW_CONCURRENCY for a vitest-backed step (Castwright#3361, behavioural) | `scripts/tests/verify-cache.low-concurrency-step-budget.test.mjs` | intermittent under local box load | Fails only when the local `test:hooks` run is under load; passes alone and on CI's Windows `test:hooks` leg. Observed on PR #4901 (branch `fix/server-4225-per-segment-tier-stamp`), which touches nothing under `scripts/`. Observed under local load, passing alone and on CI. | #4983 | Not quarantined — still gates |
| `verify-cache.run-step`: "runStepProcess re-sweep: a recycled root pid (new holder + its child) is not swept" (#3695) | `scripts/tests/verify-cache.run-step.test.mjs` | intermittent under local box load | Fails only when the local `test:hooks` run is under load; passes alone and on CI's Windows `test:hooks` leg. Observed on PR #4901 (branch `fix/server-4225-per-segment-tier-stamp`), which touches nothing under `scripts/`. Observed under local load, passing alone and on CI. | #4983 | Not quarantined — still gates |
| `verify-cache.run-step`: "runStepProcess re-sweep: pre-kill snapshot failed + short budget + root pid recycled after its exit => the holder and its child are not swept, the genuine child is" (#3695) | `scripts/tests/verify-cache.run-step.test.mjs` | intermittent under local box load | Fails only when the local `test:hooks` run is under load; passes alone and on CI's Windows `test:hooks` leg. Observed on PR #4901 (branch `fix/server-4225-per-segment-tier-stamp`), which touches nothing under `scripts/`. Observed under local load, passing alone and on CI. | #4983 | Not quarantined — still gates |
| #4960 — voice library pin/unpin: pin button toggles aria-pressed and the Pinned StatTile | `e2e/voices.spec.ts` | intermittent in CI e2e shards | `Unpin voice` not found after 15 s at `:52`. Failed 3/3 attempts in shard 8/8 of verify run 46127246853, and failed once then passed on retry in run 46127803963 (2026-11-28); passes locally. | #4960 | Not quarantined — still gates |
| `analysis.single-matcher`: `R53 / M-a` | `server/src/routes/analysis.single-matcher.test.ts` | intermittent under local box load | Passed only on retry (vitest `retry:1`) in local runs under box load; passes with `--retry=0` when run alone. Load-sensitive. | #4983 | Not quarantined — still gates |
| `analysis.single-matcher`: `A1: #3954 single-candidate T3 join` | `server/src/routes/analysis.single-matcher.test.ts` | intermittent under local box load | Passed only on retry (vitest `retry:1`) in local runs under box load; passes with `--retry=0` when run alone. Load-sensitive. | #4983 | Not quarantined — still gates |
| `analysis.single-matcher`: `P2-1` | `server/src/routes/analysis.single-matcher.test.ts` | intermittent under local box load | Passed only on retry (vitest `retry:1`) in local runs under box load; passes with `--retry=0` when run alone. Load-sensitive. | #4983 | Not quarantined — still gates |
| `analysing-multi-model`: the "section M/N" sub-bar test | `e2e/analysing-multi-model.spec.ts` | intermittent under local box load | Fails 3/3 at `--repeat-each=3` (chromium, `--retries=0 --workers=3`) on `main` (`d9f51f06`) and on PR #5112's head, always at the 8 s wait for the `section 2/5` text; passes at `--repeat-each=1` and on CI. | #5165 | Not quarantined — still gates |
| `cast-analysis-lock`: the roster-frame wait (`waitForFunction` for every `ANALYSIS_NORTHERN_STAR` character id in `cast.characters`) | `e2e/cast-analysis-lock.spec.ts` | not root-caused | Times out at 10 s intermittently on `main` (4/24 and 1/24 runs at `--repeat-each=24 --retries=0 --workers=3`; 1/10 with the #5112 baseline fix). The failing snapshot shows the Cast view with the "Re-analysis running" banner but not the full roster. Suspect (unconfirmed): a mock roster frame dropped by the analysing view's `onCastUpdate` guards after the spec navigates away, which would be spec-side or product-side. | #5161 | Not quarantined — still gates |
| `analysis.single-matcher`: `P3-1: a mid-run merge of the live bucket never sends that run's lines, or a later run's, to the merge target` ("the merged run puts its background lines on the narrator…") | `server/src/routes/analysis.single-matcher.test.ts` | intermittent under box load | Timed out at 15 s on the Windows CI leg (PR #5146, head 03115239); its retry then failed with `narrator lines (subset): expected 5 to be 2` (leftover state). Passes alone on Windows. Same load-sensitive family as the three rows above. | #4983 | Not quarantined — still gates |

_Otherwise empty — no other tests are currently quarantined or tracked here._

<!-- Graduated 2026-11-22: `server/src/routes/book-state.queue-prune.test.ts` ::
"a same-tick /start, /pause and enqueue all survive the prune" (#4244). The row
recorded a first-attempt 15 000 ms timeout on the Windows CI leg of PR #4214 (run
43951091662); the cross-attempt leak that came with it was fixed in #4404 (#4405
pins the stop/drain), but the stall itself was never reproduced (0/57 on a local
Windows box). Graduated on the owner's rule (#4244 comments, 2026-11-20 and
2026-11-21), which needs an `always-passes` Windows verdict under load: a full
`test:server` running concurrently, with the runs spread across one whole pass.
quarantine-health run
https://github.com/dudarenok-maker/Castwright/actions/runs/44950756949 (main)
gave exactly that. Windows leg, log text: "**Load: a full `npm run test:server` ran
concurrently — 5/5 run(s) fully loaded, spanning +60s to +588s from the load's
launch (9%-87% of that load's measured 672s pass, exit 0).** This is a LOADED
verdict.", and this test was always-passes 5/5. The Ubuntu leg of the same run
was an ISOLATED verdict ("Load: none — each run had the machine to itself."),
and this test was always-passes 5/5 there too. The earlier run
https://github.com/dudarenok-maker/Castwright/actions/runs/44949308168 did NOT
qualify: it covered only 7-68% of the pass and missed the late window. The test
is a normal `it` again and gates. -->

<!-- Graduated 2026-10-17: `server/src/routes/generation.test.ts` ::
"two GENUINELY concurrent chapter renders leave rerecordRtf/verifyRtf null for
both ..." (#3700). The row recorded a suspected race between the HTTP 200 and the
per-chapter stats record; that was WRONG, and this note exists so the next
investigator does not re-suspect it. `recordChapterThroughput` runs
synchronously before the response, so stats cannot lag the 200. The cross-os
log (run 38104373985, job 114366627758) shows the real cause one line above the
failure: chapter 1 FAILED with `ENOENT ... state.json` from
`finalize-chapter-write.ts` (`readJson`), and the route still answers 200 for a
failed chapter (failure rides the SSE stream), so no chapter-1 stats record was
ever written -> `byChapter.get(1)` undefined.

It was a PRODUCT race, not a test bug: finalizeChapterAudioWrite's state.json
stamp (and generation.ts's failure-path persist) was an UNLOCKED
read-modify-write, so two sibling chapters of one book finalizing together raced
(Windows: the read lands in the rename-over window -> ENOENT, failing the
chapter; elsewhere: a lost update dropping the first chapter's stamp). The
comment above it claimed "keyed by chapter id so concurrent sibling writes can't
clobber each other" - false for a whole-file rewrite.

Fixed by serialising both read-through-write blocks under a per-state.json leaf
lock (`withStateJsonLock`, workspace/file-lock.ts). Regression:
`server/src/audio/finalize-chapter-write-concurrent-state.test.ts` FORCES the
interleaving (parks the first state.json read until a second read is issued),
red before the fix (chapter stamp lost), green after. The original generation
test is unchanged and stays as the route-level check. Every other state.json
read-modify-write site now takes the same lock too (`state-json-lock.guard.test.ts`
fails the build on a new unlocked one). -->

<!-- Graduated 2026-08-12: `server/src/routes/script-review.test.ts` ::
"cancel immediately removes the job from the registry, so a same-scope retry
starts fresh instead of joining the doomed job" (#2262). Its row recorded the
class as UNDETERMINED — box contention vs. a real cancel-then-retry ordering
bug masked by `retry:1` — and that is why this note exists rather than a bare
deletion: the row carried an open question, and the next investigator should
find the answer, not the question again.

It was contention, established by MECHANISM rather than by a failure rate. The
synchronisation point was a bare 20ms wall-clock sleep before
`expect(runReview).toHaveBeenCalledTimes(2)` — the whole budget for the second
request to reach the analyzer. Positive control: shrinking 20ms -> 0ms on an
idle box reproduces the reported symptom verbatim. The feared reading is
structurally incapable of producing it: "the retry joins the doomed job" is a
PERMANENT absence of the second call, which fails at every budget and in
isolation, not a race a retry re-rolls — and `firstCall.release()` sits after
the assertion, so under the unfixed code the doomed job could never be cleaned
up in time for a late second call. Corroborated by 5 isolated `--retry=0` runs
and one full `src/routes` `--retry=0` run (128 files / 2092 tests), all green.

Fixed by polling the condition (`vi.waitFor`, 2000ms) instead of sleeping at
it, so the test is no longer timing-dependent. #2028's retry-hazard concern was
right to flag this test; it did not apply to this failure. -->

<!-- Graduated 2026-07-27: the two sleep-prevention wake-lock tests in
`server/src/routes/generation.test.ts` (#1854). They were never flaky. They
failed 100% of the time and had been red since the day they were quarantined
(9cf2e1e0) — the quarantine lane is non-gating, so nothing ever surfaced it,
and the row here recorded a "Windows tmpdir/fs contention" diagnosis the
evidence did not support (it also cited #399, a closed, unrelated sidecar
memory-leak issue). Root cause: a superagent `Request` is lazy — `.post().send()`
never sends; only `.then()`/`.end()` dispatches. Both tests hold the synth open
to assert mid-flight, so they awaited a promise resolved from inside the mocked
synth while their own request had never been dispatched. Deadlock. Fixed by
dispatching each request with `.then((r) => r)`. Cautionary note for the next
investigation: the original "passes reliably in isolation" claim, and my own
first several runs, were both artifacts of instrumentation — adding a
`p.then(...)` diagnostic to observe the hang was itself dispatching the request
and making the test pass. Measure with the probe removed. -->

<!-- Graduated 2026-06-30: `e2e/start-generation-tier-prompt.spec.ts` (#1178). The
"cold-load race" was three spec-local defects masked by implicit timing — the
"Approve cast" click firing before the cast slice hydrated (no modal), the case-D
guard premise broken by the fixture's pre-designed Eliza, and cases A/B driving a
brittle cast-design UI — plus a shared `goToAnalysing` lazy-chunk wait. Replaced
with explicit ready signals (`waitForQwenCastHydrated` / `waitForRouteReady`) and
store-seeded preconditions. See the commit for the full root-cause writeup. -->
