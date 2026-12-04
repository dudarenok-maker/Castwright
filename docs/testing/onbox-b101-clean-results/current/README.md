# B101 current side: clean Gemini run and throttle chip (#4922, parent #4920)

**Clean run: PASS** (run 4: completed, 0 `[gemini] generate failed` lines). **Throttle chip: PASS** (on screen during a 54.9 s requests-per-minute wait; a completed run with no `throttle` event never showed it).

## Setup

- This worktree (`chore/ops-onbox-b101-clean`) at `1bbf581d`: docs-only over `main` `51c8a594`. `origin/main` had moved to `cba2e282` by the end of the run and was not merged in; between the two, the paths checked (`server/src/analyzer`, `server/src/routes/analysis.ts`, `analysis-heartbeat.ts`, `src/views/analysing.tsx`, `src/components/analysing`, `src/lib/api.ts`) differ only in `tag-grammar.ts`, one analyzer test and four added lines in `api.ts`.
- Server: `npm --prefix <worktree>\server run dev` (port 8290), restarted for every attempt, stdout and stderr written to `logs/server.log` (clean runs) or `logs/server-throttle.log` (RPM=2 runs). Vite: `npm run dev:frontend` (port 5383, real backend). Both stopped afterwards by recorded pid.
- Installed packages: `@google/genai` 3.6.1, `tsx` 4.23.15, `express` 5.3.0.
- Model `gemma-4-26b-a4b-it`, real free-tier key. Reasoning `off` through the saved setting `analyzerReasoningByEngine.gemini["gemma-4-26b-a4b-it"]`; every recorded request carried `thinkingConfig.thinkingLevel = MINIMAL` (`wire-*.jsonl`). `inject-off.mjs` was **not** loaded. The observe-only [`wiretap.mjs.txt`](../../onbox-gemini-rerun-results/B101/wiretap.mjs.txt) was.
- `USER_SETTINGS_FILE` pointed at a scratch copy of the 2026-11-28 settings (`settings-reasoning-off.json`; changed: default model and engine set to Gemma/Gemini, sidecar auto-start and backups off, `setupCompletedAt` set). `DISABLE_AUTOSTART_SIDECAR=1`.
- Each attempt imported its own scratch book through `POST /api/import` and `POST /api/books`, then clicked **Start analysis** in headless Chromium (`driver.mjs.txt`, run from a scratch directory, not committed as a spec).
- **Setup redirect.** This worktree has no voice-engine runtime, so the once-per-load readiness gate sent the page to `#/setup`. The driver let it redirect and then changed the hash back to the analysing page (no reload, no request interception, no code change).
- **How the stream was read.** A page init script tees the body of the page's own analysis `fetch` and logs it, and a `MutationObserver` logs each time the throttle row enters or leaves the DOM. Both only observe. The page opens two streams per run (its own, stream 1, and the store's subscribe-only one, stream 2), so each `throttle` event appears twice. `phase` events are stripped from the committed `sse-*.txt`.

## Attempts

Times are 2026-11-29, +11:00.

| attempt | book | rate override | start | result | sentences | `generate failed` | `throttle` events (stream 1) |
|---|---|---|---|---|---|---|---|
| 1, 2 | Chapter One | none | - | never started: setup redirect (driver fault, no analysis request) | - | - | - |
| 3 | Chapter One (3,445 chars) | none | 12:32:56 | completed, 6 characters | 78 | 1 (503) | 2: `retry-after` 1.2 s, `tpm` 26.3 s |
| **4** | Chapter One | none | 12:48:21 | **completed, 6 characters** | **59** | **0** | **0** |
| RPM2-a | Chapter One | `GEMINI_RPM_GEMMA_4_26B_A4B_IT=2` | 12:54:28 | completed, 6 characters | 78 | 1 (503) | 1: `retry-after` 1.5 s; no request-cap wait |
| **RPM2-b** | whole fixture, 3 chapters | same | 13:08:15 | **stopped on purpose** once the chip was photographed twice | - | 0 | **1: `rpm` 54.9 s** |

The six characters on run 4 were Narrator, Oduvan, Maerin, Wren, Coalfall and Unknown male. 59 sentences is inside the spread the owner accepted on [#4953](https://github.com/dudarenok-maker/Castwright/issues/4953).

## Bullet 1: clean run

`clean/server-run4.log` is the whole `logs/server.log` of run 4 (LAN address redacted). `clean/select-string-run4.txt`:

```
PS> (Select-String -LiteralPath C:\Claude\Projects\wt-onbox-b101-clean\logs\server.log -SimpleMatch -Pattern '[gemini] generate failed' | Measure-Object).Count
0
```

## Bullet 2: throttle chip

- **Forced wait (RPM2-b).** Two requests left at 13:08:15; the third (chapter 3 cast) had to wait. `throttle/sse-full-rpm2.txt` at 13:08:21: `{"kind":"throttle","phaseId":0,"chapterIndex":3,"model":"gemma-4-26b-a4b-it","waitMs":54864,"reason":"rpm"}`. Screenshot `throttle/full-rpm2-chip-1.png` (13:08:22): "Throttling Gemma 4 26B · resuming in 54s · requests-per-minute cap". The chip was still there at 13:08:26 ("51s", read from the page; screenshot not committed) and left the DOM when the driver paused the run. `throttle/wire-full-rpm2.jsonl` holds two requests, none for the waiting third.
- **Why the whole fixture.** At RPM=2 on the one-chapter book (RPM2-a) the calls were too far apart to hit the cap. Its only wait was a 503 retry delay, which the chip also showed (`throttle/knock-rpm2-chip-retry-after.png`).
- **Control (run 4, override absent).** The completed run has no `throttle` event, the observer recorded no throttle row at any point, and every screenshot taken (one before the start, one every 20 s, one after the end) found no chip: `clean/run4-mid-110s-no-chip.png`. Run 4 ran **before** the override was added, not after it was removed, and on the one-chapter book, not the three-chapter one.
- **Natural waits at default limits (run 3).** The chip appeared for the 1.2 s retry delay and the 26.3 s tokens-per-minute wait, left the DOM when each ended, and did not appear otherwise (`clean/sse-run3.txt`, `clean/run3-chip-during-tpm-wait.png`). `clean/wire-run3.jsonl` shows each following request leaving as the wait ended.
- By design the server sends `throttle` only for waits over 1,000 ms (`server/src/analyzer/runner/transport-retry.ts`), so a shorter wait shows no chip.
- The RPM override was removed from `server/.env` after RPM2-b.

## Seen in passing (not investigated)

- The header chip naming "Qwen3.5 4B (local)" while Gemma ran (2026-11-28 note) did **not** appear in the screenshots looked at: the sticky header and both phase cards read "Gemma 4 26B · json".
- Run 4 spent 46 s between the cast reply (12:49:09) and the `Detected 6 characters` log (12:49:55) with no Gemini request in flight; the attribution request left 58 ms after it, so it was not a limiter wait.
- Runs 3 and 4 both logged `escalation-ch1-w0 failed to parse: schema-validation`, as in the comparison runs.
- The cover search for scratch books got HTTP 429 from Google (not a Gemini call).

## Capacity probes

`capacity-probes.txt` lists all 8. Two returned 503 (12:36:46 and 12:57:48); each was re-probed 10 minutes later and answered 200. No daily-quota error.

## Files

- `clean/`: runs 3 and 4 (stream, server log, wire summary, final result, screenshots, the count command).
- `throttle/`: RPM2-a (`*-knock-rpm2*`) and RPM2-b (`*-full-rpm2*`).
- `runs.jsonl`: one machine-readable record per analysis run that started.
- `driver.mjs.txt`: the final driver. Between attempts it gained the setup-redirect step (before run 3) and the stricter forced-wait stop condition and screenshot names (before RPM2-b). The committed copy also spells its key-scrubbing pattern in two pieces, so a search of the evidence for the key prefix stays empty.
