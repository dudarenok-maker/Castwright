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

- Shards use Vitest's `--shard=i/N`, on the fast and the slow config, with `fail-fast: false` as the e2e matrix has.
- The import-cycle check in `server-tests` runs once: in its own job or on one shard.
- Vitest assigns files to shards by path, not by duration. If one file dominates a shard, split that file along its `describe` blocks. `analysis.single-matcher.test.ts` (2.7 min on Windows) is the likely one.
- A `--changed` run can select fewer files than there are shards. An empty shard must pass; a shard that fails to start must not.

## Plan

1. Prove shard behaviour against the installed Vitest: the shards' union equals the unsharded list with no overlap, for both configs, and `--changed` with zero, one and many files.
2. Update `scripts/tests/workflow-wiring.test.mjs` first (red), then `verify.yml` (green). Add a guard that each matrix covers exactly 1..N for the N in its `--shard=i/N`, so a dropped shard cannot pass silently.
3. Correct the comments and docs that name the old jobs.
4. Push, read the real shard times from CI, and split a file only if it dominates.
