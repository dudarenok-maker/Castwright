# On-box sitting, 2026-12-14 (v1.17 sweep: one GPU sitting)

2026-12-14, Claude Opus 5.5, main `9a8dba08` (worktree `wt-onbox-sitting-2026-12-14`), with a second detached checkout for the #5517 bisect points. Five items: #5517, #2656 (row A46, discharged), #2254, #5667, #5578 (row A144, discharged here). Every result was posted on its issue; this file is the durable record and the evidence index.

Rig: the dual-GPU box. RTX 4070 Laptop 8 GB with the display attached (`CUDA_VISIBLE_DEVICES=0`) for A144, since the row names that card; RTX 5070 Ti 16 GB (`CUDA_VISIBLE_DEVICES=1`) for #5517 and #2656. Sidecar venv torch 2.11.0+cu128, qwen-tts 0.1.1. All renders and analysis ran in scratch workspaces (`castwright-workspace-sitting-1214`, `castwright-workspace-sitting-1214-vram`) holding copies of the books, with `USER_SETTINGS_FILE` pointed at a copy of the settings in each one. `C:\AudiobookWorkspace` and the real `~/.castwright/user-settings.json` were not written. Only processes started for the sitting were stopped.

| item | verdict | issue comment | owner decision owed |
|---|---|---|---|
| #5578 / A144 | **discharged**: pattern (b), a runaway decode in the audio-QA re-record of a near-silent voice | [#5578](https://github.com/dudarenok-maker/Castwright/issues/5578#issuecomment-7689458120) | decided 2026-12-15: cap `max_new_tokens`; shipped in PR #5913 |
| #5517 | cause found: commit 5fafb5bc changed the golden's probe voice; the loudness epsilon was never calibrated | [1](https://github.com/dudarenok-maker/Castwright/issues/5517#issuecomment-7687817032), [2](https://github.com/dudarenok-maker/Castwright/issues/5517#issuecomment-7688996072) | decided 2026-12-15: pin a probe voice and recalibrate the epsilon; shipped in PR #5912 |
| #2656 (A46) | resident models, not a leak | [#2656](https://github.com/dudarenok-maker/Castwright/issues/2656#issuecomment-7689600332), mirrored on [#1996](https://github.com/dudarenok-maker/Castwright/issues/1996#issuecomment-7689605363) | decided 2026-12-15: closed |
| #5667 | no hidden take change: one score pass refuses the same stale take at each later per-character commit | [#5667](https://github.com/dudarenok-maker/Castwright/issues/5667#issuecomment-7679766901) | decided 2026-12-15: option 2; shipped in PR #5910 |
| #2254 | partial: narrator-read dialogue 13.0% to 5.3%, but the baseline is a different model on older code, so recovery's own share is not isolated | [1](https://github.com/dudarenok-maker/Castwright/issues/2254#issuecomment-7724423532), [2](https://github.com/dudarenok-maker/Castwright/issues/2254#issuecomment-7756911535) | decided 2026-12-15: run recovery off on the same build. Ran 2026-12-16: recovery's own effect is 6.8% to 5.3%, mostly chapter 6 |
| C2 (#2253) | **discharged**: the persisting re-analysis carries `analysisProvenance.report.unresolved = 2323` | [#2254](https://github.com/dudarenok-maker/Castwright/issues/2254#issuecomment-7724423532) | none |
| #4054 / A124 | **discharged**: the owner closed #4054 as not reproduced on 2026-12-15 | [#4054](https://github.com/dudarenok-maker/Castwright/issues/4054#issuecomment-7723252244) | none |

## Row A124 (discharged here): silent server death evidence (#4054)

Not run in this sitting; discharged by its own criteria. A124 cleared when the boot line was recorded under all three launchers AND either a silent death's evidence was posted on #4054 or the owner closed #4054. The boot line was proven on 2026-12-12 (`onbox-2026-12-12/A124.md`). The owner closed #4054 on 2026-12-15 as not reproduced: no silent death in the five weeks since 2026-11-08, including this sitting's long server runs. The 2026-12-14 23:25 outage during the #2254 run was a system-initiated Windows reboot (System event log: Kernel-Power 109 and 577, Kernel-General 13), not a server death. The capture stays in place, and the closing comment says how to reopen with evidence.

## #5578 / row A144 (discharged here): German vs English Qwen 0.6B batch VRAM

Every run used a freshly started sidecar, `force:true`, `modelKey: qwen3-tts-0.6b`, on *Der Auftrag von Coalfall* ch2 (80 lines) and *The Coalfall Commission* ch3 (41 lines). Limits: soft recycle 7727 MB, restart limit 8414 MB (exit 43), card 8585 MB.

| run | result | per-batch `vram_reserved_mb` max | watchdog reserved peak | evidence |
|---|---|---|---|---|
| DE ch2, QA off | complete | 2657 | 4509 MB | `A144/a144-de-qaoff2.txt` |
| DE ch2, per-sentence ASR on (`qa.asr.device` cpu) | failed, recycled 2x | 1923 | 8774 MB | `A144/a144-de-asr.txt` |
| DE ch2, speaker check on | failed, recycled 2x | 1898 | 8758 MB | `A144/a144-de-spk.txt` |
| EN ch3, QA off (control) | complete | 3857 | 6128 MB | `A144/a144-en-qaoff.txt` |

`A144/a144-de-qaoff.txt` is the invalid first attempt: the scratch workspace had no `voices/`, so everything rendered on Coqui. It is kept only to show why it was discarded.

Pattern (b). All three German runs had rendered all 80 lines before the stall, so the stuck batch is the audio-QA re-record that follows the render. That QA is signal-level and runs whatever the ASR and speaker settings are. Every Oduvan line in the chapter is near-silent (RMS 0.004 to 0.009, against 0.02 to 0.12 for every other voice); sentence 29 fell under the 0.003 floor and was re-recorded. On two of three runs that re-record batch never reached end-of-sequence, and reserved VRAM rose linearly for 21 to 25 minutes until exit 43. It is not (a): the largest jumps between batches were +784 MB (DE) and +1978 MB (EN). It is not (c): allocated stayed flat between batches. It is not (d): `/health` showed only Qwen resident during the climb. ASR-on vs speaker-on is not shown to matter (n = 1 each).

Two leads for the 2026-12-11 A132 readings: in the real workspace, the German book's Maerin voice is recorded as English, so the language guard falls back to her Coqui slot and loads XTTS mid-render (the scratch copy was given a German Qwen voice for these runs); and `unknown-male` (no voice) always renders on Coqui, forcing a Qwen unload/reload before the re-record.

Incidental finding filed as [#5874](https://github.com/dudarenok-maker/Castwright/issues/5874): the #5610 batch log reads point values around each forward, so it misses the in-forward peak (4.5 GB vs 2.7 GB here), and a batch that never finishes writes no line.

## #5517: instruct golden loudness

Driver: each checkout's own `tests/golden/test_instruct_golden.py` (`_make_engine` + `_measure`), called N times, with nothing blessed. Data in `5517/`: `m5517-main.json`, `m5517-bless.json` (n = 12 each, alternating rounds of 6), `m5517-bis-<sha>.json` (bisect points, n = 6), `m5517-v-<sha>.json` (the July-13 pairs, n = 4), `m5517-v-main-junevoice.json` (main code with 1f213e4e's probe voice `.pt`/`.json`, n = 6).

- Main is +0.7 to +2.0 dB louder than 1f213e4e; 1f213e4e reproduces the committed baseline within noise on this card.
- Bisect clears #4040 (051482e5) and 5b061e5b. The shift lands at 5fafb5bc ("apply cast-data fixes to the demo samples", 2026-07-13), which rewrote the probe voice `samples/the-coalfall-commission/voices/qwen/qwen-8434989a52184d08be265.{pt,json}`. Main's code with the June voice gives roughly the blessed values.
- `LOUDNESS_DBFS_EPSILON = 0.4` is below the measured sd on unchanged code (0.36 to 1.12 dB per emotion).

## #2656 (row A46, discharged): stranded VRAM

Procedure: `docs/testing/1996-stranded-vram-measurement.md` P0 to P4, plus explicit `POST /unload {"engine":"qwen"}` and the Whisper TTL lapse. *The Coalfall Commission* ch3 on the 5070 Ti, ASR QA on with `qa.asr.device=cuda`. Captures (`/debug/memory`, `/health`, nvidia-smi) in `2656/points.jsonl`.

At confirmed idle (P3, 11 s after the render, `inflight_synth` 0): reserved 5750.4 MB, allocated 5727.2 MB, `reserved - allocated` = `inactive_split` = 23.2 MB, with Qwen 0.6B, Qwen 1.7B-Base and Whisper resident. After `/unload {qwen}` and the Whisper TTL: allocated 38.3 MB, reserved 69.2 MB. The pool is the resident models. Host RSS stays at 17.7 GB with every engine unloaded; that is the host-RAM side, not this question.

## #5667: "take changed while it was being scored"

Log reading only, from `docs/testing/onbox-2026-12-11/M4A-rerun-logs/run1-server.err.log` and `run1-server.log`, against `server/src/audio/render-integrity/aggregate.ts` and `server/src/workspace/chapter-take.ts` at main. The 08:16:32 (CH03) and 08:24:42 (CH04) lines are repeat refusals by the same score pass at later per-character commits: each is followed within 16 ms by `starting a queued score pass`, which marks the end of the pass. No sibling path changed the take. The scratch workspace `castwright-workspace-m4a-rerun` that the 12-12 notes say was kept no longer exists, so the per-character verdict files could not be checked; the character-order part of the reading is consistent but not proven.

## #2254: Night Watch attribution, before vs after paragraph recovery

Build `a0308f05` (`recoverMidParagraphTurns` on by default), local `qwen38-cw-iq3-80k`, no cloud fallback, single model, on a scratch-workspace copy of the book. A Windows reboot (2026-12-14 23:25) cut the run in chapter 8. It resumed from cached chapters 1-6 and persisted `state.json` at 2026-12-15 05:14Z. Both measurements are `scripts/measure-attribution.mjs` runs over the same workspace (`2254/nw-before.json`, `2254/nw-after.json`).

The "before" is the stored 2026-08-06 analysis: `qwen36-cw-iq4-32k`, `alignedPct` 47.4%, `flagged` 6568, predating #2253 and #2254. The "after" has `alignedPct` 99.2%, `flagged` 94, `unresolved` 2323. Model, #2253 and recovery all changed between the two runs.

| ch | merged paragraphs | narrator / spoken, before | after |
|---|---|---|---|
| 1 | 87 | 67/464 (14.4%) | 17/464 (3.7%) |
| 2 | 64 | 21/458 (4.6%) | 6/458 (1.3%) |
| 3 | 6 | 8/196 (4.1%) | 7/196 (3.6%) |
| 4 | 76 | 38/144 (26.4%) | 7/144 (4.9%) |
| 5 | 116 | 11/154 (7.1%) | 8/154 (5.2%) |
| 6 | 115 | 7/128 (5.5%) | 6/128 (4.7%) |
| 7 | 58 | 27/163 (16.6%) | 23/163 (14.1%) |
| 8 | 133 | 31/170 (18.2%) | 17/170 (10.0%) |
| 9 | 61 | 19/245 (7.8%) | 9/245 (3.7%) |
| book | | 229/2122 (13.0%) | 100/2122 (5.3%) |

- After the run, all 100 narrator lines are model-assigned. None were engine-demoted. Only 2 of 13,586 sentences were demoted book-wide (orphan id `egor`, ch7), so the drift guard that blocked the 2026-09-05 run did not fire.
- Merged-paragraph count correlates only weakly with narrator share: r = 0.24 before and 0.20 after (n = 9). Ch7 and ch8 stay elevated after the run, and merge count does not explain it.
- **Row C2 discharged:** a persisting re-analysis whose `analysisProvenance.report` carries a populated `unresolved` key (2323).
- **Found in passing:** two persisted sentences in chapter 9 are the literal `/no_think`, which the model chat template appends when `think` is false. Filed as [#5940](https://github.com/dudarenok-maker/Castwright/issues/5940).

### Isolating pass: recovery off (2026-12-16)

The owner chose this run on 2026-12-15. It used the same build `a0308f05` and the same model `qwen38-cw-iq3-80k`, with no cloud fallback. One uncommitted line flipped the default of `recoverMidParagraphTurns` in `parser.ts` from `true` to `false`, which turns recovery off everywhere the analysis parses the book. That line was never committed, and its worktree was removed. The run used a fresh scratch copy of the book (`castwright-workspace-2254-off`) with `fresh: true` and an empty analysis cache. It took 6h 15m with no interruption.

It was measured with `scripts/measure-attribution.mjs` from an unpatched build of the same commit (`2254/nw-off.json`), so spoken lines are counted the same way as in `nw-after.json`. Result posted on [#2254](https://github.com/dudarenok-maker/Castwright/issues/2254#issuecomment-7756911535).

| ch | merged paragraphs | narrator / spoken, recovery on | recovery off | Δ lines |
|---|---|---|---|---|
| 1 | 87 | 17/464 (3.7%) | 22/464 (4.7%) | +5 |
| 2 | 64 | 6/458 (1.3%) | 6/458 (1.3%) | 0 |
| 3 | 6 | 7/196 (3.6%) | 8/196 (4.1%) | +1 |
| 4 | 76 | 7/144 (4.9%) | 6/144 (4.2%) | −1 |
| 5 | 116 | 8/154 (5.2%) | 10/154 (6.5%) | +2 |
| 6 | 115 | 6/128 (4.7%) | 22/128 (17.2%) | +16 |
| 7 | 58 | 23/163 (14.1%) | 27/163 (16.6%) | +4 |
| 8 | 133 | 17/170 (10.0%) | 17/170 (10.0%) | 0 |
| 9 | 61 | 9/245 (3.7%) | 9/245 (3.7%) | 0 |
| book | | 100/2122 (5.3%) | 127/2122 (6.8%) | +27 |

- **Recovery's own effect is about 1.5 points of narrator share**, and 16 of the 27 lines come from chapter 6. Each arm is a single run, so chapter differences of 1 to 5 lines are not evidence on their own. The larger 13.0% to 5.3% drop above comes mostly from the model change and #2253.
- **Merge count does not predict where recovery helps.** Chapter 8 has the most merged paragraphs and shows no difference. Between merged paragraphs and the off-minus-on difference, r = 0.33, and r = −0.04 without chapter 6 (n = 9).
- **Book-wide, on to off:** model-assigned narrator lines 100 → 114, engine-demoted 0 → 13 (the measurement does not split demotions by chapter), unattributed speech 15 → 27 (chapter 6: 0 → 9).
- **The analysis report totals of the two runs cannot be compared.** The off run reports `alignedPct` 98.4%, `flagged` 1426 and `unresolved` 3232, and its per-chapter structure lines add up to the same 1426 flagged. The on run's 94 flagged almost certainly covers only the chapters it re-ran after the reboot.
