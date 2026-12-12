# Stage-2 numbered units — on-box acceptance run sheet

> **This is a working document.** Fill in the `Result:` lines as you run it on the box, with a real model. Do not pre-fill them. An agent task cannot run it: every measured step needs a real analyzer.
>
> Plan of record: [`docs/features/298-stage2-compact-output.md`](../features/298-stage2-compact-output.md) ("Shadow mode" and "Rollout")
> Register rows: [`onbox-acceptance-register.md`](onbox-acceptance-register.md) B112 (local analyzer) and E125 (Gemini)
> Issue: [#2366](https://github.com/dudarenok-maker/Castwright/issues/2366)

---

## 1. Purpose and scope

Plan 298 adds an opt-in stage-2 output shape, `analyzer.stage2.outputShape` (`full` / `shadow` / `compact`, default `full`). In `compact` the server numbers each call's units and the model returns one minified `[firstWord, speaker]` tuple per unit. In `shadow` each call that passes the gate makes three calls: the units call, **fullA** (today's full-text call, whose result is the one used) and **fullB** (a second full-text call on the same span, the **control**). Unit tests pin every rule against mocks. Only a real model can show whether the reject rate, the speaker agreement, the shift runs and the token saving clear the go bars that gate the default flip.

English only. The language table is `UNIT_LANGUAGES`; Russian is a follow-up and is only checked here to see it skipped.

There is **no separate control run**: fullB, made inside every `shadow` call, is the control.

Every figure comes from the committed aggregation script (`server/src/analyzer/stage2-units-aggregate.ts`), never from a hand calculation. Run it with:

```
npx tsx server/scripts/stage2-units-aggregate.ts --shadow <dir> [--shadow <dir> ...]
npx tsx server/scripts/stage2-units-aggregate.ts --check-calls <inboxDir> --chapters <ids> --run-start <iso> --mode shadow
```

The sheet carries no book text. Keep every copied `inbox/` and `outbox/` outside the repo: they hold book text.

## 2. Preconditions

- [ ] A build of this branch (or its merge) on the box, server restarted.
- [ ] Two English books the operator owns, plus *The Coalfall Commission* (`server/src/__fixtures__/the-coalfall-commission.md`, imported as a book).
- [ ] The structure engine on (`analyzer.structure.enabled`), `allowCloudFallback` off for the Group B row.
- [ ] A model and context size recorded for the run (name, `numCtx`).

## 3. Rules that apply to every measured run

1. **Work on a copy of the book.** Import it again, or copy its workspace folder. Never measure the operator's working copy.
2. **Reasoning off.** Set the analyzer's reasoning setting to `off` (the `reasoning` value `StageRunner` reads) for both rows. Every usage report's `reasoningLevel` must confirm it; a report with `reasoningTokens` above 0 appears in `reasoningTokensSeen` and marks a misconfigured run. A with-reasoning run may be reported beside it, never gated.
3. **Force fresh stage-2 calls** with `POST /api/manuscripts/:id/analysis/chapters` and a body of `{ "chapterIds": [<the measured chapters>] }`, on a copy already analysed once. Name only the measured chapters. **Never** `POST /api/manuscripts/:id/analysis` with `fresh: true`.
4. **Hold the SSE stream open** to the terminal event with a client that reads to the end (`curl -N`). The job is sticky and closing the stream does not abort it; the stream is held only to know when the run ended. A `stage1_shrink_refused` event means the run failed: **void it**: do not copy it (rule 6's copy is for a run that passed rule 5), delete every `*.shadow.json` from the live outbox, and rerun.
5. **Prove the run made stage-2 calls, before copying anything.** On the live `server/handoff/inbox/`:
   `npx tsx server/scripts/stage2-units-aggregate.ts --check-calls server/handoff/inbox --chapters <ids> --run-start <iso> --mode shadow`
   It passes when each measured chapter has a stage-2 inbox file (`<manuscriptId>-stage2-ch<N>[-c<seq>].md`) newer than the run start and, in shadow, at least one `stagec2` and one `stagef2` file per stage-2 file. A failure voids the run: copy nothing, and delete every `*.shadow.json` from the live outbox before the rerun, because the rerun writes `.r2` names and its copy would otherwise carry the voided run's records.
6. **After each run**, copy `server/handoff/inbox/` and `server/handoff/outbox/` out into **one directory per run** (for example `run-1/`, `run-2/`), then **delete every `*.shadow.json`** from the live outbox before the next run. The server never overwrites a shadow record: a second run that finds `<m>-stagec2-ch1.shadow.json` already there writes `<m>-stagec2-ch1.r2.shadow.json`, so a missed delete never loses a record. It does leave the old record in the live outbox, and the next run's copy then carries it: that record is a stranger to this row (a probe, another mode, a voided run), and the aggregation drops only exact repeats, not strangers. Start each row's first measured run (4.2.1, 5.2) with the live outbox empty of `*.shadow.json`. Pool the runs in 4.2 by passing every run directory.
7. **Before the forked-prompt, language and structure-engine-off checks**, clear the handoff directory, so "no `stagec2-ch*` file" is a statement about that run.
8. **Minimum sample, per row:** at least 100 units-attempted calls and at least 200,000 compared characters in `unitsVsFullA`. Below either, the script's verdict is `insufficient` and the row is not a pass.

## 4. Group B row (B112): local analyzer

### 4.1 Schema probe, one call per engine (do this first)

1. With the knob at `shadow`, analyse **one chapter** on Ollama (local) using rules 1 to 5 of section 3, then apply rule 6: copy `inbox/` and `outbox/` into their own `probe-<engine>/` directory (never one of the `--shadow` run directories) and delete every `*.shadow.json` from the live outbox.
2. Repeat on the OpenAI-compatible endpoint with structured output **on**, then **off**, each time with rule 6 after it.
3. For each, read that chapter's `stagec2` inbox file, its outbox file and its `.shadow.json`, from that engine's `probe-<engine>/` copy. It passes when the request was accepted with `stage2UnitsGrammarSchema`, the reply parsed under `stage2UnitsSchema` with exactly N entries each carrying an echo, and the reply was minified (one line).
4. An engine that fails is recorded and left out of the later runs.

Result: ______

### 4.2 `shadow` to the minimum sample

1. **Delete every `*.shadow.json`** from the live outbox. With the knob at `shadow`, run chapters of two English books (copies) and of *The Coalfall Commission*, repeating sections 3.3 to 3.6 for each run until the sample reaches the minimum (3.8).
2. Aggregate every run together by repeating `--shadow` once per run directory (the outbox copy from 3.6): `npx tsx server/scripts/stage2-units-aggregate.ts --shadow run-1/outbox --shadow run-2/outbox ...`. Pass every run of this row and no run of another row or mode. The report's `invalid` list and its per-record names carry the directory, so a record is traceable to its run. A `duplicate records dropped: N` line means a record reached the pool twice; N above 0 means a directory was passed twice or a delete was missed, so check the run directories before trusting the figures.
3. Record the report and the figures named in section 6.

Result: ______

### 4.3 `compact` on the same chapters

1. Set the knob to `compact` and rerun the same chapters.
2. Record wall clock per chapter, the count of `fallback` lines in the log, and the narrator share against the `full` run.
3. Run the plan's walkthrough steps 2 to 4: the "Attributed ~N" counter moves; no sentence shows a `[tag]`; setting the knob back to `full` and re-analysing one chapter logs no `stage2-units` line.

Result: ______

### 4.4 Endpoint leg

`shadow`, then `compact`, on one English chapter through an OpenAI-compatible endpoint (llama-swap or llama.cpp), structured output on and off.

Result: ______

### 4.5 Gate legs (clear the handoff directory before each; section 3.7)

1. Knob at `compact`, a Russian chapter: `skipped: language=ru` is logged once and no `stagec2-ch*` file is written.
2. Knob at `compact` with `prompt.sentenceAttribution` forked: the fork skip line appears once and no `stagec2-ch*` file is written.
3. Knob at `compact` with `analyzer.structure.enabled` off: `skipped: analyzer.structure.enabled is off` appears once and no `stagec2-ch*` file is written.

Result: ______

## 5. Group E row (E125): Gemini, no GPU

1. Set the analyzer engine to Gemini. Do the schema probe (4.1) in `json` and then `schema` mode, with `analyzer.gemini.structuredOutput` set accordingly, applying rule 6 after each (into `probe-json/`, `probe-schema/`).
2. Delete every `*.shadow.json` from the live outbox, then `shadow` to the minimum sample (4.2) with `analyzer.gemini.structuredOutput` at its default `json`, then, after deleting every `*.shadow.json` again, to the same minimum with it at `schema`. `schema` mode needs its own shadow sample: the go bars are read per mode, never pooled across modes (aggregate each mode's runs on their own).
3. `compact` on *The Coalfall Commission* and one chapter of an English book, with `analyzer.gemini.structuredOutput` at its default `json` and again at `schema` (4.3).
4. Record the same figures as the Group B row, plus any `RECITATION` block in either shape and the runner-retry count in `json` mode.

Pass: the same go bars; no new block reason.

Result: ______

## 6. The go bars, and where each figure comes from

Every bar is read from the aggregation script's output for the pooled shadow records. A row passes only when the script's `verdict` is not `insufficient` and all four bars hold.

| Bar | Script output field | Definition (from the plan's "Rollout") |
|---|---|---|
| **1. Reject rate ≤ 5%** | `rejectRate` (reasons in `rejectsByReason`) | (units replies rejected by U1 to U5 + units calls ending in `AnalyzerInvalidOutputError` + units calls ending in `AnalyzerTruncatedError`) ÷ units calls attempted (calls that passed the gate), pooled over every shadow run. |
| **2. Speaker disagreement** | `unitsDisagreement` against `controlDisagreement` (`unlocatedChars` and `excludedFromBar2` reported beside them) | Pooled units-vs-fullA disagreement ≤ pooled fullB-vs-fullA disagreement + 0.5 points, where disagreement = 1 − Σ`agreeingChars` ÷ Σ`comparedChars` over the records whose units reply was accepted, per character. One record set for both pools: a record whose fullB threw, or that is more than 10% unlocated on either side of either comparison, is left out of both (counted and listed in `excludedFromBar2`). |
| **3. Zero `shift` runs in accepted replies** | `shiftAccepted` (must be empty); `speechOnlyAccepted` and `controlShRunRate` are reported, not gated | Counts every run in `shRunClasses`, not only the longest. `speech-only` runs are counted and reported, not gated. SH-RUN's false-flag rate is reported from `controlShRun` (fullB as the reply against fullA). |
| **4. Output tokens ≤ 40%, reasoning off** | `tokenRatio` (`excludedFromTokens`, `callsWithoutUsage` and `reasoningTokensSeen` reported beside it) | Pooled over every units-attempted call: (Σ output tokens of the units attempt, both transport calls if the runner retried, + Σ output tokens of fullA for each call whose units reply was not accepted) ÷ Σ output tokens of fullA ≤ 0.40. A call that threw before returning a transport result is left out and listed; if those exceed 5% of units-attempted calls the row is `insufficient`. A null ratio makes the row `insufficient`, never a pass. |

Also record from the shadow records, reported and not gated: runner retries, emotion disagreement (`emotionDisagreement`), `serverStampedEmotions`, `evRun`, echo counts, splits (`splits`), mixed units (`mixedUnits`), and wall clock.

A row that passes also needs: no stored sentence carries a `[tag]`.

## 7. Closing the rows

Close B112 and E125 in the register only when each carries the script's printed report (`verdict`, every bar's figure, the `--check-calls` output per run) and the model, context size and build used. Rows are removed by the thread that publishes the live view, with `--discharging`.
