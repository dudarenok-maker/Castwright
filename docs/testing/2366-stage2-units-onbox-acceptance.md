# Stage-2 numbered units — on-box acceptance run sheet

> **This is a working document.** Fill in the `Result:` lines as you run it on the box, with a real model. Do not pre-fill them. An agent task cannot run it: every measured step needs a real analyzer.
>
> Plan of record: [`docs/features/archive/298-stage2-compact-output.md`](../features/archive/298-stage2-compact-output.md) ("Revision 2026-12-24", "Shadow mode" and "Rollout"; where they disagree, the revision wins)
> Register rows: B112 (local analyzer) and E125 (Gemini), both discharged 2026-12-29 and removed from the register; outcomes in section 7 and in [`onbox-acceptance-register-history.md`](onbox-acceptance-register-history.md)
> Issue: [#2366](https://github.com/dudarenok-maker/Castwright/issues/2366)

---

## 1. Purpose and scope

Plan 298 adds a second stage-2 output shape, `analyzer.stage2.outputShape` (`full` / `shadow` / `compact`, default `compact`). In `compact` the server numbers each call's units and the model returns one minified `[number, firstWord, speaker]` tuple per unit (an optional fourth element holds extras). In `shadow` each call that passes the gate makes three calls: the units call, **fullA** (today's full-text call, whose result is the one used) and **fullB** (a second full-text call on the same span, the **control**). Unit tests pin every rule against mocks. Only a real model can show whether the reject rate, the speaker agreement, the shift runs, the token saving and the lost-speaker check clear the go bars. The first run, on the old shape without the number, failed: see "Run 1" below. The `shadow` steps in sections 4 and 5 were never run to the sample the bars need; see section 7 for what settled the rows.

**The default is `compact` since 2026-12-24** (owner decision, ahead of this re-run). B112 now checks a live default instead of gating a flip. **On Gemini** the app did not use the shape from 2026-12-25 to 2026-12-29; since 2026-12-29 it uses it for English, German, Spanish and French. E125 was settled by the #6180 test, which forces the shape (section 5). On the local model the numbered shape was measured by that test and run in the app (section 7). An unset knob means `compact`, so set `full` explicitly wherever a step needs a `full` run.

These rows are run on English only. The language table is `UNIT_LANGUAGES`, one list per analyzer engine (`local`: `en`, `de`, `es`, `fr`, `ja`, `zh`, `ru`; `gemini`: `en`, `de`, `es`, `fr`; `openai`: `en`). When these rows were run, on 2026-12-29, Russian was on no list and was only checked to see it skipped; it has been on the `local` list since 2026-12-30 (#6593), so that leg no longer skips on the local model.

There is **no separate control run**: fullB, made inside every `shadow` call, is the control.

Every figure comes from the committed aggregation script (`server/src/analyzer/stage2-units-aggregate.ts`), never from a hand calculation. Run it with:

```
npx tsx server/scripts/stage2-units-aggregate.ts --shadow <dir> [--shadow <dir> ...]
npx tsx server/scripts/stage2-units-aggregate.ts --check-calls <inboxDir> --chapters <ids> --run-start <iso> --mode shadow|compact
```

The sheet carries no book text. Keep every copied `inbox/` and `outbox/` outside the repo: they hold book text.

## 2. Preconditions

- [ ] A build of this branch (or its merge) on the box, server restarted.
- [ ] Two English books the operator owns, plus *The Coalfall Commission* (`server/src/__fixtures__/the-coalfall-commission.md`, imported as a book).
- [ ] The two measured books have no line breaks inside their paragraphs (an EPUB, not a PDF or a hard-wrapped `.txt`): a wrapped chapter whose lines are not joined runs full text and is not measured. Since #6301 one of any book format whose lines are joined (`joined wrapped lines ch=<id>` in the log) makes a units call; in `shadow` it writes a record, and the aggregate script counts every record in the directories it is given.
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
   Leave out of `--chapters` every chapter whose server log shows `[analysis:stage2-units] skipped: line breaks inside paragraphs ch=<id>`. It runs full text and makes no units call, which is correct, but naming it fails the check and would void a good run.
6. **After each run**, copy `server/handoff/inbox/` and `server/handoff/outbox/` out into **one directory per run** (for example `run-1/`, `run-2/`), then **delete every `*.shadow.json`** from the live outbox before the next run. The server never overwrites a shadow record: a second run that finds `<m>-stagec2-ch1.shadow.json` already there writes `<m>-stagec2-ch1.r2.shadow.json`, so a missed delete never loses a record. It does leave the old record in the live outbox, and the next run's copy then carries it: that record is a stranger to this row (a probe, another mode, a voided run), and the aggregation drops only exact repeats, not strangers. Start each row's first measured run (4.2.1, 5.2) with the live outbox empty of `*.shadow.json`. Pool the runs in 4.2 by passing every run directory.
7. **Before the forked-prompt, language and structure-engine-off checks**, clear the handoff directory, so "no `stagec2-ch*` file" is a statement about that run.
8. **Minimum sample, per row:** at least 100 units-attempted calls and at least 200,000 compared characters in `unitsVsFullA`. Below either, the script's verdict is `insufficient` and the row is not a pass.

## Run 1 (old shape), failed (2026-12-23/24)

These results are for the old `[firstWord, speaker]` shape, build `0fc681f8`. They do not count towards a row and are not to be re-measured. Local model `qwen38-cw-iq3-80k`, Ollama on the RTX 5070 Ti only, reasoning off. Gemini `gemini-3.5-flash-lite`, reasoning `minimal` (its lowest), no reasoning tokens.

Each sample was stopped at 15 calls, so the script's own verdict is `insufficient`. The rows failed because more than 5 rejects rule out 5% in 100 calls.

| Figure | Local | Gemini `json` | Gemini `schema` |
|---|---|---|---|
| Rejects | 10 of 15 | 7 of 15 | 10 of 15 |
| Disagreement, units vs control | 0.96% vs 0.00% | 6.85% vs 5.12% | 4.61% vs 0.26% |
| Shift runs in accepted replies | 0 | 0 | 0 |
| Token ratio | 92.26% | 75.77% | 93.73% |

- **Rejects by reason, 27 in all:** 20 wrong count, 5 `echo-mismatch`, 1 `shifted`, 1 invalid JSON.
- **Schema probes:** Ollama and the llama-swap endpoint (structured output on, then off) each returned 79 entries for 78 units, so they miss the "exactly N" rule. Gemini `json` was accepted; Gemini `schema` was rejected.
- **`compact` legs:** Gemini 5 of 8 replies fell back; local Coalfall 3 of 3; llama-swap 1 of 1 with structured output on and 1 of 1 off. Every fallback finished in full text. Back on `full`, no `stage2-units` line was logged.
- **Gate legs** (Russian, forked prompt, structure engine off): all three passed.
- **Not done:** the on-screen "Attributed ~N" counter check (the `compact` walkthrough).

## 4. Group B row (B112): local analyzer

Run the legs in this order: 4.1, 4.2, 4.3, 4.4, 4.6. Gemini (section 5) comes only after every local bar holds.

### 4.1 Schema probe, one call per engine (do this first)

1. With the knob at `shadow`, analyse **one chapter** on Ollama (local) using rules 1 to 5 of section 3, then apply rule 6: copy `inbox/` and `outbox/` into their own `probe-<engine>/` directory (never one of the `--shadow` run directories) and delete every `*.shadow.json` from the live outbox.
2. Repeat on the OpenAI-compatible endpoint with structured output **on**, then **off**, each time with rule 6 after it.
3. For each, read that chapter's `stagec2` inbox file, its outbox file and its `.shadow.json`, from that engine's `probe-<engine>/` copy. It passes when the request was accepted with `stage2UnitsGrammarSchema`, the reply parsed under `stage2UnitsSchema` with entry numbers exactly 1..N (each once), each entry carrying an echo, and the reply was minified (one line). Use the server's own grammar and prompt.
4. An engine that fails is recorded and left out of the later runs.

Result: 2026-12-29, build `c3333604e`: the endpoint `compact` legs (section 4.4) ran in the app with structured output `schema` and off, 0 fallbacks each. A `shadow` probe as written here (inbox, outbox and shadow record per engine) was not run.

### 4.2 Reject screen (`compact`)

1. With the knob at `compact` (the default), run chapters of the book copies until at least 100 units calls have been made. At about 30 s a call that is about 50 minutes, and roughly as long again for cast detection and escalation, plus fallbacks.
2. In `compact` a units call writes a `stagec2` inbox file, and a `stage2` file only when it falls back. Run `--check-calls` (3.5) with `--mode compact`: each measured chapter needs a fresh `stagec2` file and no fresh `stagef2` file. Count the fresh `*-stagec2-ch*.md` files as the units calls, and the `[analysis:stage2-units] ... fallback reason=` log lines as the rejects. `reason=truncated` counts too; that span is re-split rather than re-run in full text. Apply rule 6 after each run.
3. **More than 5 rejects in the first 100 calls stops the row here.** Record the rejects by reason; `unit-numbers` and `unknown-speaker` are the two new ones.
4. From the `[analysis:structure] ch=... aligned=...%` log lines, fill one row per chapter. Below 80% the structure engine corrects nothing.

| Book | Chapter | `aligned=` |
|---|---|---|
| | | |

Result: not run as written (no 100-call reject screen, no `aligned=` table). Owner decision, 2026-12-29.

### 4.3 `shadow` to the minimum sample

1. **Delete every `*.shadow.json`** from the live outbox. With the knob at `shadow`, run chapters of two English books (copies) and of *The Coalfall Commission*, repeating sections 3.3 to 3.6 for each run until the sample reaches 100 units-attempted calls and 200,000 compared characters (3.8). This takes about 10 hours.
2. **Do not stop early because of rejects:** this sample is the only source for bars 2, 3 and 5. Stop early only when bar 3 or bar 5 has failed.
3. Aggregate every run together by repeating `--shadow` once per run directory (the outbox copy from 3.6): `npx tsx server/scripts/stage2-units-aggregate.ts --shadow run-1/outbox --shadow run-2/outbox ...`. Pass every run of this row and no run of another row or mode. The report's `invalid` list and its per-record names carry the directory, so a record is traceable to its run. A `duplicate records dropped: N` line means a record reached the pool twice; N above 0 means a directory was passed twice or a delete was missed, so check the run directories before trusting the figures.
4. Record the report and the figures named in section 6, then read the bar 5 cases (section 6).

Result: not run. The shadow go bars were not re-run; quality rests on the #6180 blind test (section 7). Owner decision, 2026-12-29.

### 4.4 Endpoint and `compact` legs

**Endpoint:** `shadow`, then `compact`, on one English chapter through an OpenAI-compatible endpoint (llama-swap or llama.cpp), structured output on and off.

Result: 2026-12-29, build `c3333604e`, model `openai:llamaswap::qwen38-gsqrco-iq3-96k`: `compact` legs passed with structured output `schema` (116 s, 1 units call, 0 fallbacks) and off (94 s, 1 units call, 0 fallbacks). `shadow` on the endpoint was not run.

**`compact`:** on the local analyzer, set the knob back to `compact` (the default) and rerun the chapters of 4.3:

1. Record wall clock per chapter, the count of `fallback` lines in the log, and the narrator share against a run with the knob at `full`.
2. Run the plan's walkthrough steps 2 to 4: the "Attributed ~N" counter moves; no sentence shows a `[tag]`; setting the knob back to `full` and re-analysing one chapter logs no `stage2-units` line.

Result: 2026-12-29, run in the app on the RTX 5070 Ti, `qwen38-cw-iq3-80k:latest`, build `c3333604e`: the on-screen counter climbed through 246 distinct counts with 0 page errors; one real fallback (unknown speaker) was handled. `compact` against `full`: *The Coalfall Commission* 205 s against 493 s, narrator share 0.665 against 0.667, 3 units calls, 0 fallbacks; a 7-chapter English book 776 s against 2207 s, narrator share 0.611 against 0.608, 12 units calls, 0 fallbacks.

### 4.5 Gate legs (clear the handoff directory before each; section 3.7)

Legs 1 to 3 passed in Run 1. The gate code has changed since build `0fc681f8` (leg 4), so run all five.

1. Knob at `compact`, a Russian chapter: `skipped: language=ru engine=local` is logged once and no `stagec2-ch*` file is written.
2. Knob at `compact` with `prompt.sentenceAttribution` forked: the fork skip line appears once and no `stagec2-ch*` file is written.
3. Knob at `compact` with `analyzer.structure.enabled` off: `skipped: analyzer.structure.enabled is off` appears once and no `stagec2-ch*` file is written.
4. Knob at `compact`, one prose chapter of an English PDF: `joined wrapped lines ch=<id>` is logged once for it, a `stagec2-ch*` file is written, and the sentences shown for it are whole. This leg is new since Run 1.
5. Knob at `compact`, one prose chapter of an English hard-wrapped `.txt` with blank lines between its paragraphs (a Project Gutenberg file): `joined wrapped lines ch=<id>` is logged once and a `stagec2-ch*` file is written. Read the chapter in the manuscript view: every sentence is whole, none is cut at a line end of the file, and none has a stray hyphen. This leg is new since Run 1 (#6301).

Result: 2026-12-29, build `c3333604e`: all five legs passed. Russian (leg 1), forked prompt (leg 2) and structure engine off (leg 3) made 0 units calls. The wrapped PDF (leg 4) and wrapped `.txt` (leg 5) legs each made 2 units calls with 0 fallbacks.

### 4.6 Read the speech units that differ

After the `shadow` run, the aggregation report picks up to 50 speech units where the units reply and fullA give different speakers (`differing unit N: ...`) and shows the two answers unlabelled. Do not open `differing-units-key.json` until every unit is judged. Read each against the text and count: units right, full text right, unclear. This is the only check of which format is right. It does not decide the row; take the result to the owner.

Result: not run (it needs a `shadow` run).

## 5. Group E row (E125): Gemini, no GPU

**This row is to be settled by the #6180 test**, which forces the shape; the steps and pass rule below say what has to be measured. (From 2026-12-25 to 2026-12-29 the app did not use the shape on Gemini; it does again for English, German, Spanish and French, so the steps below write `stagec2` files.)

Start this only after every local bar holds. Numbering the units does not explain Run 1's bar 2 miss on Gemini (1.7 and 4.4 points over the control), so it may well fail again. The only Gemini calls with the numbered shape are the #6180 pilot's.

1. Set the analyzer engine to Gemini. Do the schema probe (4.1) in `json` and then `schema` mode, with `analyzer.gemini.structuredOutput` set accordingly, applying rule 6 after each (into `probe-json/`, `probe-schema/`). The pass rule is 4.1's: numbers exactly 1..N.
2. Delete every `*.shadow.json` from the live outbox, then `shadow` to the minimum sample (4.3) with `analyzer.gemini.structuredOutput` set to `json` (the default `auto` would send the short reply as `schema`), then, after deleting every `*.shadow.json` again, to the same minimum with it at `schema`. `schema` mode needs its own shadow sample: the go bars are read per mode, never pooled across modes (aggregate each mode's runs on their own).
3. `compact` on *The Coalfall Commission* and one chapter of an English book, with `analyzer.gemini.structuredOutput` set to `json` and again to `schema` (4.4, `compact`).
4. Record the same figures as the Group B row, plus any `RECITATION` block in either shape and the runner-retry count in `json` mode.

Pass: the same go bars; no new block reason. Take the result to the owner either way.

Result: steps 1 to 3 not run; closed 2026-12-29 by owner decision on the #6180 blind test. `gemini-3.5-flash-lite`: English +0.77 (interval −1.19 to +2.93) on the first 60 passages (−0.58 over all 119, worked out later), 298 s against 1348 s, 64,385 against 407,390 output tokens, 0 of 76 short calls fell back. Gemini `schema` mode was not measured. From the #6180 PR on, the app uses the short format on Gemini for English, German, Spanish and French.

## 6. The go bars, and where each figure comes from

Every bar is read from the aggregation script's output for the pooled shadow records. A row passes only when the script's `verdict` is `pass`, or is `needs-reading` and every bar 5 case was read and found not to be a lost speaker. `fail` and `insufficient` are not passes. An accepted call with a failed full-text call is listed as `not checked by bar 5`, and any such call keeps the row from passing: the verdict is `insufficient`, unless another bar already makes it `fail`. Bar 2 stays as it is even when its miss comes only from one person being in the roster twice: the row is still a miss, and the owner decides what follows.

| Bar | Script output field | Definition (from the plan's "Rollout") |
|---|---|---|
| **1. Reject rate ≤ 5%** | `rejectRate` (reasons in `rejectsByReason`) | (units replies rejected by U1 to U5, including `unit-numbers` and `unknown-speaker`, + units calls ending in `AnalyzerInvalidOutputError` + units calls ending in `AnalyzerTruncatedError`) ÷ units calls attempted (calls that passed the gate), pooled over every shadow run. |
| **2. Speaker disagreement** | `unitsDisagreement` against `controlDisagreement` (`unlocatedChars` and `excludedFromBar2` reported beside them) | Pooled units-vs-fullA disagreement ≤ pooled fullB-vs-fullA disagreement + 0.5 points, where disagreement = 1 − Σ`agreeingChars` ÷ Σ`comparedChars` over the records whose units reply was accepted, per character. One record set for both pools: a record whose fullB threw, or that is more than 10% unlocated on either side of either comparison, is left out of both (counted and listed in `excludedFromBar2`). |
| **3. Zero `shift` runs in accepted replies** | `shiftAccepted` (must be empty); `speechOnlyAccepted` and `controlShRunRate` are reported, not gated | Counts every run in `shRunClasses`, not only the longest. `speech-only` runs are counted and reported, not gated. SH-RUN's false-flag rate is reported from `controlShRun` (fullB as the reply against fullA). |
| **4. Output tokens ≤ 40%, reasoning off** | `tokenRatio` (`excludedFromTokens`, `callsWithoutUsage` and `reasoningTokensSeen` reported beside it) | Pooled over every units-attempted call: (Σ output tokens of the units attempt, both transport calls if the runner retried, + Σ output tokens of fullA for each call whose units reply was not accepted) ÷ Σ output tokens of fullA ≤ 0.40. A call that threw before returning a transport result is left out and listed; if those exceed 5% of units-attempted calls the row is `insufficient`. A null ratio makes the row `insufficient`, never a pass. |
| **5. No lost speaker** | `lostSpeakers` (printed as `bar 5 lost speakers`, with each case) | For each accepted `shadow` reply: every non-narrator id that fullA and fullB both give to the same three or more units, where the units reply gives that id fewer than half of them. A person reads each case. The row fails if in any of them the units reply gives the lines to the wrong person; another roster entry for the same person is not a failure, and is noted. |

Also record from the shadow records, reported and not gated: runner retries, emotion disagreement (`emotionDisagreement`), `serverStampedEmotions`, `evRun`, echo counts, splits (`splits`), mixed units (`mixedUnits`), and wall clock.

**Reading bar 5.** The report prints each case with the two answers in random order and not labelled. Read each in the text, because full text can be the wrong side. Do not open `lost-speakers-key.json` (written into the first `--shadow` directory) until every case is decided. Each aggregation run draws a new order and rewrites the key, so keep the report that goes with it. Also record the `unknown speakers` count.

| Case | Answer chosen as right | Lost speaker? | Note |
|---|---|---|---|
| | | | |

A row that passes also needs: no stored sentence carries a `[tag]`.

## 7. Closing the rows

**Closed 2026-12-29, without the report this section asks for.** B112 passed 18 of 18 checks in the app (sections 4.4 and 4.5); the owner accepted the #6180 blind test for quality (local English +2.27 points for the short format, 95% interval +0.66 to +4.19, 120 passages) in place of the shadow go bars. E125 was closed by owner decision on the same test (section 5). No `verdict`, bar figure or `--check-calls` output was produced. The text below is the rule as it stood.

Close B112 and E125 in the register only when each carries the script's printed report (`verdict`, every bar's figure including bar 5 and the reader's decisions, the `--check-calls` output per run) and the model, context size and build used. Rows are removed by the thread that publishes the live view, with `--discharging`.
