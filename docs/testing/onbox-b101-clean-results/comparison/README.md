# B101 clean comparison: `369b644e` against `802bab81` on Gemini (#4921, parent #4920)

**Comparison result: PASS.** 6 characters on all 10 counted runs; attributed sentences 57 to 78 (median 78) on `369b644e` and 59 to 78 (median 78) on `802bab81`.

## Sides and setup

- **`369b644e`** (PR #3349's merge commit) and **`802bab81`** (its first parent), each in a throwaway detached worktree, ports 8601 and 8602, each with its own scratch workspace, `USER_SETTINGS_FILE` (`{"autoStartSidecar": false}`) and `DISABLE_AUTOSTART_SIDECAR=1`. Both worktrees were removed afterwards, junctions first.
- `node_modules` and `server/node_modules` were junctions to the primary checkout on both sides, so both ran the same installed packages (`@google/genai` 2.30.0, `tsx` 4.23.15, `express` 5.3.0), not what either commit's lockfile pins.
- Neither commit has a reasoning-level setting, so **both** sides ran with the same two preloads as the 2026-11-28 run: [`wiretap.mjs.txt`](../../onbox-gemini-rerun-results/B101/wiretap.mjs.txt) (observes) and [`inject-off.mjs.txt`](../../onbox-gemini-rerun-results/B101/inject-off.mjs.txt) (adds `thinkingConfig.thinkingLevel = MINIMAL`; its "BASE SIDE ONLY" header comment predates this run). The comparison is symmetric, and neither side sends the unmodified app's request. All 36 counted requests carried the field.
- Model `gemma-4-26b-a4b-it` on both sides, real free-tier key.
- Book: "Chapter One — The Knock" only (`the-coalfall-commission.md` lines 7-62, 3,445 characters), one scratch book per side through `POST /api/import` then `POST /api/books` (title "B101 Knock", author "Castwright", standalone, `en`).
- Driver (`driver.mjs.txt`): `POST /api/manuscripts/<id>/analysis {"model":"gemma-4-26b-a4b-it","fresh":true}`, sides alternating, one run at a time, 45 s apart, one tiny probe before each run.

## Runs

Times are 2026-11-29, +11:00. "Sentences" is the count in the final stream result; it equals the raw attribution reply's count in every run. "generate failed" counts `[gemini] generate failed` lines in that run's server output; every one was status 503. No Gemini request got a 429.

| # | side | run | start | characters | sixth character | sentences | wall | generate failed | throttle events |
|---|---|---|---|---|---|---|---|---|---|
| 1 | `369b644e` | 1 | 11:14:52 | 6 | Voice in the dark | 78 | 151 s | 2 | 2 |
| 2 | `802bab81` | 1 | 11:18:15 | 6 | Voice in the dark | 59 | 123 s | 0 | 0 |
| 3 | `369b644e` | 2 | 11:21:10 | 6 | Unknown male | 78 | 147 s | 0 | 0 |
| 4 | `802bab81` | 2 | 11:24:30 | 6 | Unknown male | 78 | 149 s | 0 | 0 |
| 5 | `369b644e` | 3 | 11:27:55 | 6 | voice in the dark | 57 | 235 s | 0 | 0 |
| 6 | `802bab81` | 3 | 11:33:50 | 6 | Unknown male | 78 | 228 s | 0 | 0 |
| 7 | `369b644e` | 4 | 11:48:32 | 6 | Unknown male | 78 | 187 s | 1 | 2 |
| 8 | `802bab81` | 4 | 11:52:34 | 6 | Unknown male | 78 | 147 s | 0 | 0 |
| 9 | `369b644e` | 5 | 11:55:53 | 6 | Voice in the dark | 78 | 178 s | 2 | 3 |
| 10 | `802bab81` | 5 | 11:59:43 | 6 | Unknown male | 78 | 152 s | 1 | 1 |

| side | runs | characters | sentences, sorted | median |
|---|---|---|---|---|
| `369b644e` | 5 | 6 on every run | 57, 78, 78, 78, 78 | 78 |
| `802bab81` | 5 | 6 on every run | 59, 78, 78, 78, 78 | 78 |

The other five characters were Narrator, Oduvan, Wren, Maerin and Coalfall on every run.

## Judgement

The rule (#4921): PASS needs the same character count on every run, overlapping attributed-sentence ranges, and medians within 2 sentences. All three hold (6 everywhere; 57-78 and 59-78 overlap; medians differ by 0), so **PASS**. Five runs a side is enough to apply that rule; it is not enough to compare how often each side returns a low count (once each here).

## Wire requests (`request-comparison.txt`)

- One endpoint, one set of top-level keys and one `generationConfig` across both sides: `temperature` 0.2, `maxOutputTokens` 8192, `responseMimeType` JSON, `thinkingLevel` MINIMAL.
- The cast request is byte-identical, manuscript id aside, in all 10 runs on both sides.
- The attribution system instruction is identical in all runs. Its user text differs only in the roster that run's cast reply returned. Where the roster matched, the two sides sent identical requests: one such request got 78 sentences twice from `369b644e` and 59 from `802bab81`; another got 78 on both sides.
- The speaker-escalation request varies the same way, with the roster and the sentences it follows.
- Every stage-2 result covers the same text as the source chapter (letters and digits equal, audio tags ignored), so a 57 or 59 result groups sentences differently and drops no text.

## Not counted (`preliminary/`)

The first driver registered each book with `POST /api/manuscripts` (in memory only). Each side completed one run that way: `369b644e` 6 characters, 78 sentences; `802bab81` 6 characters, 59 sentences. The server then dropped the record, and the next three attempts (`369b644e` runs 2 and 3, `802bab81` run 2) were refused with `unknown_manuscript` before any Gemini request. The two completed runs are left out because their cast request lacks the book-author block that a stored book sends, so it is not the same request as the counted runs'. With them included the result is unchanged (both medians stay 78, both sides still 6 characters).

## Seen in passing (not investigated)

- On all 12 completed runs, both sides, the escalation pass logged `escalation-ch1-w0 failed to parse: schema-validation`: the reply was a JSON array where an `{"assignments": [...]}` object was asked for. It reassigns speakers only and does not change the counts above.
- Confirming each scratch book made the app try a cover search, which Google answered with HTTP 429 (not a Gemini call).

## Files

- `sse-<side>-run<N>.txt`: analysis stream per run (log, throttle, error lines and result counts).
- `stage2-<side>-run<N>-<sentences>.json`: characters and attributed sentences from the final result.
- `runs.jsonl`: one machine-readable record per counted run.
- `request-comparison.txt`: the request diff between the sides.
- `wire-<side>-requests-responses.jsonl`: per-request wire summary (generation config, status, sizes, usage; no headers).
- `server-gemini-lines.txt`: `[gemini]` lines from each run's server output (redirected to scratch files, not `logs/server.log`).
- `capacity-probes.txt`: all 18 probes with times and results. Two returned 503 (10:55:53 and 11:38:29); each was re-probed 10 minutes later and answered 200.
- `driver.mjs.txt`: the run driver.
