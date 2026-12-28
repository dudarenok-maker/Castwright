# Split the server test jobs in CI (#6656, #6657)

Approved by the owner on 2026-12-28.

## Why

A server PR waits 24 to 39 minutes for `verify.yml`. Three jobs run the whole server suite (about 1,113 files) unsharded: Windows (24 to 39 min), the ffmpeg floor (16 to 20) and Server tests (15 to 19). Everything else is under 8 minutes. Estimated target: 8 to 10 minutes.

## Goals and limits

- Every test still runs on every platform it runs on today.
- The required check keeps the name `npm run verify`, and fails if any shard fails, is cancelled or is skipped.
- Scope conditions stay on steps, never on jobs (a skipped job fails the aggregator).
- No change to `maxWorkers`, retries or timeouts of the tests themselves.
- Not in scope: removing tests. A scan found 39 exact copies in about 28,400 tests, many of them deliberate frontend/server mirrors.

## Approaches

1. **Remove the wait, then shard (chosen).** #6656 removes a retry wait that takes most of the 6.5 to 8 minutes of `own-voice-write-paths.test.ts`. #6657 shards.
2. Shard only. One shard stays as long as that file.
3. Move Windows to nightly. Fastest, but Windows breakages show up after merge.

## Design

| Today | After |
|---|---|
| `windows-tests` (frontend, server, hooks in sequence) | `windows-server` matrix 1-4, `windows-frontend`, `windows-hooks` |
| `server-tests` | matrix 1-3 |
| `ffmpeg-floor` | matrix 1-3 |

- Shards use Vitest's `--shard=i/N`, with `fail-fast: false` as the e2e matrix has. The two Linux jobs shard the fast and the slow config; Windows runs only the fast config.
- The import-cycle check runs once, on `server-tests` shard 1.
- Windows calls `npm --prefix server run test -- --shard=i/4`: the root `npm run test:server` drops `--shard`. This form also keeps the `pretest` ffmpeg check.
- `scripts/tests/cross-os-ffmpeg-install.test.mjs` also named the old Windows job, so its timeout guards changed too.
- Vitest assigns files to shards by path, not by duration, so the balance drifts as test files are added. No file split is planned: no file dominates a shard once #6656 is in.
- A `--changed` run can select fewer files than there are shards. An empty shard must pass; a shard that fails to start must not.

## Plan

1. Prove shard behaviour against the installed Vitest: the shards' union equals the unsharded list with no overlap, for both configs, and `--changed` with zero, one and many files.
2. Update `scripts/tests/workflow-wiring.test.mjs` first (red), then `verify.yml` (green). Add a guard that each matrix covers exactly 1..N for the N in its `--shard=i/N`, so a dropped shard cannot pass silently.
3. Correct the comments and docs that name the old jobs.
4. Push and read the real shard times from CI.

The 8 to 10 minute target assumes #6656 is merged and runners are not queued. A server PR goes from 17 to 26 parallel jobs, and the observed peak was 40 at once, so PRs that land together can queue.

## Addendum 2026-12-29: higher shard counts (#6694)

Approved by the owner. `windows-server` goes from 4 to 6 shards, `windows-frontend` from 1 job to 2 shards and `ffmpeg-floor` from 3 to 4 shards. `server-tests` and `e2e` do not change. This replaces the counts in the Design table and in the `i/4` command above. A server PR gains 4 parallel jobs (26 to 30, not counting `detect` and the aggregator).

Slowest shard per job, in seconds of job time. "Before, measured" is four runs of 2026-12-28 (52383036477, 52383652575, 52376284851, 52283432289), less one run for two of the rows: the frontend was out of scope in 52376284851, and one floor shard in 52283432289 lost its apt install and ran no tests. "After, measured" is the PR run 52391549518, then the unscoped run 52392979200. "Predicted" replays Vitest's shard assignment (sha1 of the path) on the current counts and on the new ones, with the per-file times in those logs on two worker threads for the server suite and three for the frontend.

| Job | Before, measured | Before, predicted | After, predicted | After, measured |
|---|---|---|---|---|
| `windows-server` (4 to 6) | 439 to 516 | 441 to 516 | 377 to 439 | 439, 416 |
| `windows-frontend` (1 to 2) | 398 to 498 | 450 to 474 | 285 to 297 | out of scope, 219 |
| `ffmpeg-floor` (3 to 4) | 357 to 378 | 358 to 376 | 307 to 337 | 316, 312 |

- The frontend figure is the least certain: it was fitted to three unsharded runs, with up to 52 s of error, and came out about 70 s too high.
- `windows-server` stays the slowest of the three. 6 shards save less than the count suggests, because one of them collects more of the heavy files. 7 shards are predicted at 362 to 421 s.
- Wall time: 8.2 min for the PR run (recent server PRs took 9 to 10) and 10.4 min for the unscoped run, where some jobs waited up to 167 s for a runner. More shards would mostly add waiting; the next gain has to come from the slow test files.
