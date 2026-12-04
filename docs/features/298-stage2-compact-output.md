---
status: active
shipped: null
owner: null
---

# Compact stage-2 output: anchored segments, text rebuilt from the source (#2366)

> Status: active. The owner chose the shape and the rollout on 2026-12-04 (see "Decisions"). No product code exists yet; this PR is the plan only.
> Key files: `server/src/routes/analysis.ts` (`attributeChapterStage2`), `server/src/analyzer/stage2-chunk.ts`, `server/src/analyzer/stage2-coverage.ts`, `server/src/analyzer/dialogue-structure/aligner.ts`, `server/src/handoff/schemas.ts`, `server/src/handoff/protocol.ts`, `server/src/analyzer/runner/transport-analyzer.ts`, `skills/audiobook-sentence-attribution.md`
> URL surface: none (analysis pipeline; one new row on the Advanced settings page, group "Analyzer chunking & truncation guards")
> OpenAPI ops: none. `Sentence` in `openapi.yaml` is unchanged.
> Issue: [#2366](https://github.com/dudarenok-maker/Castwright/issues/2366)

## Summary

Stage 2 asks the model for one JSON entry per sentence **including the sentence's full text**, so annotating a book means regenerating it. On the one measured call (issue #2366, local `qwen36-cw-iq4-32k`, *Ночной дозор*) the model wrote 13,720 output tokens against 7,910 input, and generation was 99.1% of the call.

This plan adds a second, opt-in output shape. The model still decides where each sentence starts and who speaks it, but returns only the speaker and the **first few words** of each sentence (an anchor). The server finds each anchor in the chapter text it already holds and cuts the sentence text out of the **source**. Nothing downstream changes, because the server hands on the same `SentenceOutput[]` it does today. When an answer cannot be located exactly, in order, that one call is repeated in today's full-text shape.

The model never returns a sentence number in the new shape, so there is no index that can drift.

The default stays `full`. A later, separate PR changes it to `compact` for every engine once both on-box rows pass. That PR is not part of this plan's task list.

## Benefit / Rationale

- **User:** a local analysis of a long book finishes in roughly half the time or less (estimate below). Every spoken word is the manuscript's own text; the model can no longer paraphrase, drop a dash, or swap `ё` for `е` in what gets read aloud.
- **Technical:** output tokens per stage-2 call fall by an estimated 55 to 65% (range and method in "Token estimates"). On Gemini the same cut is billed output tokens, and the reply recites at most four words per sentence instead of the whole chapter.
- **Architectural:** the text a book is rendered from stops depending on a model copying it correctly. The coverage question changes from "did roughly the right number of words come back" to "did every anchor land, in order, with no line skipped".

## Decisions (owner, 2026-12-04)

Recorded on [#2366](https://github.com/dudarenok-maker/Castwright/issues/2366), comment "Owner choices on the draft plan 298 (2026-12-04)".

1. **Shape: speaker plus anchor.** The model keeps segmenting; the server cuts the text from the source (shape B-trim below). A server pre-split (shape D) is not built here.
2. **Text the model drops today: compact speaks every word of the chapter body.** This is accepted after the shadow run shows what it adds. No strip is built in this plan. A deterministic strip is added later only if the shadow records show a real class of text that should not be spoken; that would be its own issue.
3. **A forked attribution prompt: compact is skipped.** While `prompt.sentenceAttribution` is forked, the run uses the full-text shape and logs one line saying so.
4. **Default: stays `full` until both on-box rows pass.** Then a separate PR changes it to `compact` for every engine. There is no per-engine knob.
5. **Confidence in the compact reply: only when below 0.75.** An absent `confidence` means 0.9. (The draft's recommendation; the owner did not object.)

Settled in this plan without an owner choice, each with its reason:

- **A reply that puts one segment across two lines is rejected, not split.** A split would invent an attribution for the orphaned line, which is the silent error this plan exists to avoid.
- **No compact retry before the fallback.** A retry costs a model call to save a model call.
- **A new optional `Analyzer` method, not a flag on `StageCall`.** The return type differs, and a flag would make `runStage2Chapter`'s return type depend on its input.
- **The compact call gets its own handoff key.** `writeInbox` removes the previous response under the same key (`server/src/handoff/protocol.ts:27-34`), so a fallback or shadow full-text call under the compact call's key would delete the compact reply that explains the fallback.

### Still open

Nothing is open for the owner. Two values are set by measurement, not by choice, and the on-box rows record them before the default-change PR: the segment-count floor (V8, starting at 0.6) and the anchor length (starting at four words).

The adversarial review of this plan (the `assumption-checker` pass) has not run on this revision.

## Findings from reading the code

### 1. There is no server sentence list before the call

The stage-2 prompt carries the raw chapter body (`server/src/routes/analysis.ts:3482` for the whole-chapter prompt, `:3569` for a section). The skill tells the model to "split each chapter into sentences" (`skills/audiobook-sentence-attribution.md:9`) and to split a quote from its dialogue tag inside one source sentence (`:134-176`). Segmentation is the model's work. An "ids only" answer therefore has nothing to refer to unless the server pre-splits the chapter first.

### 2. Dropping `text` alone cannot reach the issue's target

The measured call: 7,910 prompt tokens evaluated, 13,720 generated. The chapter text appears once in each. So the text is at most the body's share of the prompt:

- if the 9,229-byte skill (the system prompt) was evaluated in that call, the body is about 5,000 tokens, about 36% of the output;
- if llama.cpp served the skill from its prompt cache, the body is up to about 7,300 tokens, about 53% of the output.

Either way **47 to 64% of the output is the JSON envelope**: `id`, `chapterId`, `characterId`, `confidence`, key names and punctuation, repeated for every sentence. A design that only removes `text` saves at most 36 to 53%. The envelope has to shrink too. (No tokenizer was run for this plan; these are bounds from the issue's own two numbers.)

### 3. The issue's #1984 citation is not about index drift

`orphanSpoken` counts speech spans whose `characterId` does not resolve against `cast.json` (`server/src/store/attribution-health.ts:58-60`). It is not a sentence index sliding. The repo has no measurement of a model mis-numbering sentences, because nothing keys on the model's `id` today: the chunk path renumbers ids itself (`server/src/analyzer/stage2-chunk.ts:475`) and alignment keys on text. The worry is real but unmeasured, which is a reason to choose a shape with no model-supplied index at all.

### 4. Healthy chapters lose words today

The coverage floor is 0.6 because "healthy chapters measured 0.65–1.0 against their prose" (`server/src/analyzer/stage2-coverage.ts:40-46`). Words the model leaves out of `text` are never synthesised. Rebuilding text from the source brings them back. Decision 2 accepts this; the shadow record's "words newly spoken" field shows what they are.

## Every job `text` does today

"Seam" is the point where a stage-2 reply becomes `SentenceOutput[]`: the `callForBody` closure in `attributeChapterStage2` (`server/src/routes/analysis.ts:3745-3775`). Both analysis jobs reach it: the main job at `analysis.ts:7844` and the subset (Re-analyse) job at `:10318`.

| # | Job | Consumer (`file:line`) | At the seam, or after it |
|---|---|---|---|
| J1 | **Segmentation.** The entries' text boundaries are the sentence split, including quote/tag splits | `skills/audiobook-sentence-attribution.md:9`, `:134-176`; no server split exists (`analysis.ts:3482`, `:3569`) | at |
| J2 | **The words that are spoken** | `server/src/tts/synthesise-chapter.ts:933` (`buildSentenceGroups`), `:946`, `:2579` | after |
| J3 | **Coverage ratio and ending check** (dropped or looped prose) | `server/src/analyzer/stage2-coverage.ts:303-304`, `:318`, `:326-327`, `:339-340` | at |
| J4 | **Duplicated-block check** (the loop signature) | `stage2-coverage.ts:255-287`, `:330` | at |
| J5 | **Dialogue collapse and markers-lost checks** (read the leading dash off each sentence's text) | `stage2-coverage.ts:197-220`, `:372-373`, `:415-422` | at |
| J6 | **Alignment key** for the dialogue-structure engine | `server/src/analyzer/dialogue-structure/aligner.ts:570-610` (needles built from `s.text` at `:584`), called at `analysis.ts:3634` | after |
| J7 | **Narrator default** (is this line spoken?) | `server/src/analyzer/narrator-default.ts:50`, `:79`; called at `analysis.ts:3890` | after |
| J8 | **Scene-break flags** | `server/src/analyzer/scene-breaks.ts:45-52`; called at `analysis.ts:3899` | after |
| J9 | **Tagged-line recovery** and the minor-cast fold | `server/src/analyzer/recover-tagged-lines.ts:25-30` | after |
| J10 | **Attribution-health metric** | `server/src/store/attribution-health.ts:26-29` (`alignSentences`) | after |
| J11 | **ASR content check** of a rendered sentence | `server/src/tts/synthesise-chapter.ts:3189` | after |
| J12 | **Stored and public shape**: `text` is required | `server/src/handoff/schemas.ts:124-129`; `openapi.yaml:9792-9798` | after |
| J13 | **Later passes and the eval harness** read stored text | `server/src/handoff/schemas.ts:176-192` (emotion pass), `server/src/analyzer/attribution-eval/capture.ts:12-16`, `diff-runs.ts:5-15` | after |

Three things depend on the reply's shape without reading `text`:

| # | Dependency | Where |
|---|---|---|
| S1 | Live "Attributed ~N" counter counts `"characterId":` in the stream | `server/src/analyzer/sentence-progress.ts:22-25`, used at `analysis.ts:7783` |
| S2 | Chunk budgets assume output is about the size of input | `server/src/analyzer/stage2-chunk.ts:42-47`, `:49-69`; `server/src/config/registry.ts:137` |
| S3 | The skill is user-forkable, and a fork describes the full-text shape | `server/src/analyzer/runner/prompt.ts:46-52`; `server/src/config/registry.ts:1252-1261`; `server/src/config/prompts.ts:70-83` |

**The design consequence.** If the server rebuilds `text` at the seam, J2 and J6 to J13 are untouched: they receive the same type with exact source text. Only J1 and J3 to J5 need an answer, plus S1 to S3.

## Candidate shapes

Token figures are estimates against the measured call, built from finding 2 and hand counts of the JSON. Shadow mode (task 6) replaces them with measurements.

| | Shape | Estimated output cut | Who segments |
|---|---|---|---|
| A | **Ids only**, `{id, characterId}`, no server list | n/a | nobody |
| B-plain | **Anchor per sentence**, keys unchanged: `{characterId, start, confidence}` | 35 to 45% | model |
| **B-trim** | **Anchor per sentence, trimmed envelope**: `{who, start}` plus `confidence` only when low. **Chosen (decision 1)** | **55 to 65%** | model |
| C | **Hash prefix** of each sentence instead of words | n/a | model |
| D | **Server pre-split**, numbered units in the prompt, model returns `{id, who}` for each | 75 to 80% | server |
| E | D with **ranges**: `{from, to, who}` | 85 to 90% | server |
| F | **Anchored runs**: one entry per paragraph plus one per speaker change; server sentence-splits each run | 65 to 85% | model for speaker changes, server for sentences |
| G | **Sparse**: only non-narrator lines returned | highest | either |
| H | **Leave it** | 0 | model |

Scored against the jobs:

| | J1 segmentation | J2 spoken words | J3/J4 truncation and loops | J5 dialogue checks | Drift | Failure it risks |
|---|---|---|---|---|---|---|
| A | **fails**: no list to index | fails | fails | fails | total trust in a model index | not buildable as stated |
| B-plain / B-trim | unchanged (model) | exact source text | anchors must be found in order; no segment may run across a line; end-of-section attestation | collapse check unchanged; markers-lost cannot happen (dashes come from the source) | none: no index exists | an anchor binds to an earlier copy of the same words inside the previous sentence, moving one boundary by a few words; a lumped quote+tag inside one line |
| C | unchanged | exact | as B | as B | none | a language model cannot compute a hash; it would invent one. Rejected |
| D | **replaced** by `parseChapterStructure` spans; unproven against real chapters; no quote/tag split for a language without a conventions table (`dialogue-structure/lang/index.ts:10` covers ru, en, es, fr, de, zh, ja) | exact | strongest: every id 1..N answered exactly once | unchanged | model writes unit k+1's speaker under id k; needs its own detector | a segmentation regression across every newly analysed book, in attribution, guard and audio at once |
| E | as D | exact | ranges must tile 1..N | unchanged | an off-by-one `to` shifts every later boundary | as D, plus systematic shift |
| F | sentence split moves to a server regex (`sentence-progress.ts:10-14`, `stage2-chunk.ts:196-233`) | exact | strongest of the anchor shapes: every line start must be an anchor | unchanged | none | sentence boundaries change for every book ("Dr. Smith"); per-sentence confidence and emotion become per-run |
| G | either | exact | **blind**: a reply cut short reads as "the rest is narrator" | partly, collapse check only | n/a | silent dialogue-to-narrator. Rejected |
| H | unchanged | model copy | today's guard | today's | none | none; cost stays |

Why B-trim over D: D is the cleaner end state and the previous exploration said so, but it replaces the model's segmentation with a parser nobody has compared against real chapters, and it removes the quote/tag split for unsupported languages. That comparison cannot be done by reading code. B-trim keeps today's segmentation for every language, including those with no conventions table, and its shadow mode records exactly the data needed to judge D and F later (how often the model's boundaries coincide with the parser's spans).

## Design (B-trim)

### Wire shape

```json
{
  "segments": [
    { "who": "narrator", "start": "The forge had gone" },
    { "who": "oduvan", "start": "\"Leave it,\"" },
    { "who": "narrator", "start": "said Master Oduvan, without" },
    { "who": "oduvan", "start": "\"Whoever it is can", "confidence": 0.6, "emotion": "whisper" }
  ],
  "end": "let in quickly.\""
}
```

- One entry per sentence-segment, in reading order, split exactly as the skill splits today.
- `start`: the segment's first four words copied from the source, or the whole segment when it is shorter.
- `who`: a roster id or `narrator`.
- `confidence`: optional. The model writes it only when below 0.75; the server fills 0.9 when it is absent (decision 5). The 0.75 "Low confidence" line is unchanged, and the structure engine already replaces model confidence with a derived one on aligned sentences (`server/src/analyzer/dialogue-structure/cross-examine.ts:8`).
- `emotion`: optional, as today.
- `end`: the last four words of the section. The model's statement that it reached the end.
- No `id`, no `chapterId`, no `text`. The server numbers segments 1..N in array order, and the routes already stamp `chapterId` themselves (`analysis.ts:7993`, `:10496`).

A new zod schema `stage2CompactSchema` (strict) sits beside `stage2Schema` (`server/src/handoff/schemas.ts:164-174`). It is used for structured decoding and for validation on every engine. It must also work with no grammar at all: Gemini defaults to JSON mode without a schema (`server/src/config/registry.ts:91-98`), and every reply is validated and retried once regardless (`server/src/analyzer/runner/stage-runner.ts:86-115`).

### Rebuilding the sentences

A new pure module, `server/src/analyzer/stage2-compact.ts`:

```
rehydrateCompactStage2(body, compact) ->
    { ok: true,  sentences: SentenceOutput[] }
  | { ok: false, reason: CompactRejectReason, detail: string }
```

It normalises the body with the aligner's existing offset-preserving normaliser (`buildNormalizedMap`, `aligner.ts:82-163`: quote and dash glyphs, case, `ё`/`е`, whitespace), so an anchor is matched the way alignment already matches text, and a hit maps back to raw body offsets. Then, walking the segments in order with a cursor:

| Rule | Check | Reject reason |
|---|---|---|
| V1 | the normalised anchor is non-empty | `empty-anchor` |
| V2 | the anchor is found at or after the cursor. Exact match only, no prefix or fuzzy fallback. The cursor then moves to the **end** of the matched anchor | `anchor-not-found` |
| V3 | the match does not start in the middle of a word (same test as `isMidWordHit`, `aligner.ts:268-270`) | `anchor-mid-word` |
| V4 | the anchor text does not occur a second time inside its own segment (between its match and the next anchor's match) | `anchor-ambiguous` |
| V5 | no attributable word precedes the first anchor | `leading-gap` |
| V6 | no segment carries attributable words on two different lines. A line is the paragraph unit the structure parser and `sourceSpeechHalfCount` already use (`stage2-coverage.ts:248-250`) | `segment-spans-lines` |
| V7 | `end` matches the body's last words, and the last segment contains them | `end-missing` |
| V8 | segment count is at least 0.6 of `countSentencesHeuristic(body)` (`sentence-progress.ts:10-14`). The 0.6 is a starting value, calibrated from the shadow records before the default changes | `too-few-segments` |

A segment's text is the raw body slice from its anchor to the next anchor, trimmed. The last segment runs to the end of the body. Segments tile the body by construction, so no word can be lost or repeated. This is what decision 2 accepts: every attributable word of the body is spoken.

Every rule fails in the same direction: the reply is discarded and the call is repeated in the full-text shape. No rule "repairs" a reply.

### What happens to the guard

| Today's evidence | Under compact |
|---|---|
| Coverage ratio below 0.6 (dropped prose) | Cannot occur: segments tile the body. A reply that stops early is caught by V7 (no valid `end`) or V6 (the last anchored segment would swallow the following lines) |
| Coverage ratio above 1.6, duplicated block (a loop) | A re-emitted sentence lies behind the cursor, so V2 fails. If the same words also occur later, the segment before it spans lines and V6 fails |
| Ending present | V7 |
| Markers lost (#2342) | Cannot occur: the leading dash is the source's own |
| Dialogue collapse (#2325) | Unchanged and still live. `validateStage2Coverage` still runs on the rebuilt sentences inside `runStage2WithCoverageGuard` (`stage2-coverage.ts:696`), and this check reads `characterId` |
| Deterministic-failure stop and re-split (`stage2-coverage.ts:728-732`, `stage2-chunk.ts:447-454`) | Unchanged; it now only ever sees a collapse verdict or a full-text fallback's verdict |

The remaining gap, stated plainly: inside **one line**, a model that skips a boundary merges two sentences under one speaker (a quote and its tag read in one voice). V6 cannot see inside a line. V8 catches it in bulk, and the structure engine's existing `lumped` detection (`aligner.ts:600-603`) catches it per sentence for the seven supported languages, with better input than today because the rebuilt text aligns exactly. The equivalent today is the model lumping the same quote and tag into one `text`; compact does not create this failure.

### Per-call flow and fallback

Inside `callForBody` (`analysis.ts:3745-3775`), when the knob says `compact`:

1. Build the same prompt as today. Call the analyzer's new optional method `runStage2ChapterCompact` (same arguments as `runStage2Chapter`).
2. `rehydrateCompactStage2(subBody, reply)`.
3. On `ok`, return `{ sentences }`. The chunker, guard, structure engine and persistence proceed unchanged.
4. On a reject, or on `AnalyzerInvalidOutputError` from the compact call, log one line (`[analysis:stage2-compact] ch=<n> seq=<k> fallback reason=<reason>`), count it, and call today's `runStage2Chapter` for the same span. Its result is returned as if compact had never been tried.
5. Every other error propagates untouched: truncation still drives the chunker's re-split (`stage2-chunk.ts:430-436`), and unreachable, abort, blocked and reasoning-overflow keep their existing handling.

There is no compact retry. A failed compact attempt is the cheap one.

The method is optional on `Analyzer`, like `runNonStoryClassification` (`server/src/analyzer/types.ts:152`). An analyzer or test double without it runs full-text. `FallbackAnalyzer` (`server/src/analyzer/index.ts:437-440`) and the lazy proxy (`:311`) forward it, so the local-to-Gemini fallback keeps working. `OpenAIAnalyzer` wraps each stage method in `withEndpointId` (`server/src/analyzer/openai.ts:100-102`); the compact method gets the same wrapper, or an endpoint call would lose its endpoint id.

**Handoff key.** The compact call is keyed `2c-ch{n}` and `2c-ch{n}-c{seq}`, from a new `stage2CompactHandoffKey` beside `stage2HandoffKey` (`server/src/handoff/protocol.ts:61-63`), with the two forms added to the `HandoffKey` union (`:35-45`). The full-text call keeps `2-ch{n}` exactly, so with the knob at `full` no filename changes, and a fallback leaves both the rejected compact reply and the full-text reply on disk.

Chunk budgets stay sized for the full-text shape in this plan. A fallback re-runs the same span in full text, so the span must still fit that shape.

### The prompt

A second skill file, `skills/audiobook-sentence-attribution-compact.md`, registered as `prompt.sentenceAttributionCompact` and as skill name `per_chapter_stage2_compact`. It is the current skill with "What to produce" (`skills/audiobook-sentence-attribution.md:12-77`), the `text`/`id`/`chapterId` lines of "Rules" (`:78-92`) and the confidence instruction rewritten for the compact shape. The "Emotion delivery" (`:93-124`), "Attribution heuristics" (`:125-133`) and "Splitting dialogue from narrative tags" (`:134-177`) sections stay word for word, pinned by a drift-guard test (the pattern used for the two rule blocks at `analysis.ts:3382-3390`, tested at `server/src/routes/analysis.test.ts:8638`).

If the operator has forked `prompt.sentenceAttribution` (`readPrompt(...).isForked`, `server/src/config/prompts.ts:70-83`), compact is skipped for that run and one line is logged (`[analysis:stage2-compact] skipped: prompt.sentenceAttribution is forked`), because their edits are not in the compact skill (decision 3). The check is made once per chapter, at the top of `attributeChapterStage2`.

### The knob

`analyzer.stage2.outputShape`, enum `full | shadow | compact`, default `full`, env `STAGE2_OUTPUT_SHAPE`, group `analyzer-chunking` (the block at `server/src/config/registry.ts:121-221`), `apply: 'live'`, `risk: 'medium'`. Wiring owed in the same commit as the registry entry:

- the read at the seam through `configValue`, once per call, so a live change applies to the next call. `server/src/config/registry-knob-read.guard.test.ts` fails the build on a knob with no resolver-backed read, so the entry and its read cannot land apart;
- `npm run config:sync` so `server/.env.example` carries it (`npm run config:check` fails otherwise);
- no frontend change: the Advanced settings page renders any registry enum from its descriptor (`src/components/settings/override-row.tsx:431`).

### Shadow mode

`shadow` runs both shapes for every call. The full-text result is the one used. The compact reply is rebuilt and compared, and one JSON record per call is written next to the handoff forensics:

- validation verdict and reject reason;
- **boundary agreement**: share of the full-text sentences' start offsets (from `locateSentenceRanges`, `aligner.ts:658-675`) that are also compact boundaries;
- **speaker agreement**: share of body characters carrying the same `characterId` in both;
- **words newly spoken**: body words present in the compact result and absent from the full-text one (finding 4, decision 2). The record keeps the text of each run of such words, so a reader can see what kind of text it is;
- output tokens and generation time for each call (Ollama `evalCount`/`evalDuration`, `server/src/analyzer/analyzer-eval-stats.ts:12-19`; other transports `usage.outputTokens`, `server/src/analyzer/runner/transport.ts:96`).

Shadow doubles the cost of a run. It is a measurement mode, never a default.

Two full-text runs of the same chapter also disagree with each other. The on-box protocol therefore measures that control first, and judges compact against it, not against 100%.

### Rollout

1. This plan's PR ships everything with the default `full`. Behaviour for every existing install is byte-identical.
2. The two on-box rows below are run in `shadow`, then in `compact`.
3. V8 and the anchor length are calibrated from the shadow records. The owner reads the "words newly spoken" records and says whether any class of text needs a strip (decision 2).
4. When both rows pass, a separate PR changes the default to `compact` for every engine (decision 4). It is one registry line, its release note, and the `full`-is-byte-identical test in task 4 moving to an explicit override.

Undo at any point: set the knob back to `full`. Nothing stored changes shape, so no migration exists in either direction.

## Token estimates

Per entry, today, compact JSON: about 22 to 24 envelope tokens plus the sentence text. In the measured call that is about 41 tokens per entry if the call held about 330 entries (the entry count is itself inferred, not measured).

| Shape | Envelope per entry | Text or anchor per entry | Total | Cut |
|---|---|---|---|---|
| Today | ~24 | ~17 | ~41 | n/a |
| B-plain | ~16 | ~9 | ~25 | ~40% |
| B-trim | ~8 | ~7 | ~15 | ~60% |

At 25.8 tokens/s a 60% cut takes the measured 8.9-minute call to about 3.6 minutes. Short dialogue lines are their own anchor, so a dialogue-heavy Russian chapter saves less on text than an English narrative one; the envelope saving applies to both. Fallbacks subtract from this: a call that falls back costs the compact attempt plus today's full call.

All figures here are hand estimates. Key-name token counts differ by tokenizer. The on-box rows record the real ones.

## Architectural impact

- **New seams:** `analyzer/stage2-compact.ts` (pure); the optional `Analyzer.runStage2ChapterCompact`; `stage2CompactSchema`; the `2c-ch{n}` handoff key; the `analyzer.stage2.outputShape` knob; the `prompt.sentenceAttributionCompact` prompt.
- **Invariants preserved:** OpenAPI stays the type source of truth and `Sentence` does not change. `SentenceOutput` with required `text` remains the only shape past the seam. No new `server/src/gpu/` import edge. No write to `cast.json` or `state.json` is added or moved.
- **Migration:** none. The analysis cache, `manuscript-edits.json` and every stored sentence keep today's shape. A cached chapter is reused whichever shape produced it.
- **Reversibility:** the knob. With `full`, the new code is not reached.

## Invariants to preserve

1. Everything after the seam receives `SentenceOutput[]` with non-empty `text` (`server/src/handoff/schemas.ts:124-162`).
2. With the knob at `full`, stage-2 prompts, requests and handoff filenames are byte-identical to before this plan (`analysis.ts:3745-3775`, `stage2-chunk.ts:521-532`, `protocol.ts:61-63`).
3. A compact reply is never partly used. It is accepted whole or discarded whole.
4. Rebuilt segments tile the body: joining them in order, with the whitespace between, reproduces every attributable word of the body exactly once.
5. `validateStage2Coverage` still runs on every accepted result, compact or not (`stage2-coverage.ts:696`, `stage2-chunk.ts:476-481`).
6. The model's reply carries no sentence index in the compact shape, and no code path trusts one.
7. Truncation (`AnalyzerTruncatedError`) still reaches the chunker's re-split and never triggers a full-text fallback.
8. The compact and full skills share their attribution, splitting and emotion sections word for word.

## Task breakdown

Seven tasks, in order, one PR. **Each task is one commit**: one coherent change, its tests, and its mutation check (the implementer applies each listed mutation, sees the named test go red, and reverts it; the commit message says so). Tasks 1 to 6 need no model, GPU, sidecar or network: every analyzer is a test double. Behaviour that only a real model can show is not an agent task; it is the two on-box rows that task 7 adds.

Test commands. Every new test file below runs in the main server battery: `npm --prefix server run test -- <path relative to server/>`. `server/src/analyzer/gemini.test.ts` is in `SLOW_FILES` (`server/vitest.config.slow.ts:45-57`), is excluded from that battery, and runs only with `npm --prefix server run test:slow -- src/analyzer/gemini.test.ts`. No task edits it, but task 3 changes the class `GeminiAnalyzer` extends (`server/src/analyzer/gemini.ts:38`), so task 3 runs it as a regression check. No new test file in this plan belongs in `SLOW_FILES`.

The shared fixture is `server/src/__fixtures__/the-coalfall-commission.md`, Chapter One (`:9` onward), with a new committed full-text attribution of that chapter at `server/src/analyzer/__fixtures__/stage2-compact/coalfall-ch1.full.json` (hand-written to the skill's rules, not model output) and a test helper `toCompact(full, words)` that derives the compact reply from it.

### Task 1. Compact schema and the rebuild function

*Benefit (technical):* the whole safety argument lives in one pure, exhaustively testable function before any model is involved.

- **What:** `stage2CompactSchema` and its `Stage2CompactOutput` type; `rehydrateCompactStage2` with rules V1 to V8; export `buildNormalizedMap` (no behaviour change in the aligner); the Coalfall fixture and `toCompact` helper.
- **Files:** `server/src/handoff/schemas.ts` (new schema after `:174`, type beside `:204-205`); `server/src/analyzer/stage2-compact.ts` (new); `server/src/analyzer/dialogue-structure/aligner.ts:82` (add `export`); `server/src/analyzer/__fixtures__/stage2-compact/coalfall-ch1.full.json` (new); `server/src/analyzer/stage2-compact.test.ts` (new).
- **Acceptance:**
  - `rehydrate(body, toCompact(full, 4))` returns the fixture's speakers and texts, ids 1..N, and the texts tile the body (invariant 4).
  - An absent `confidence` comes back as 0.9; a present one is kept.
  - One case per reject reason, each built by damaging the Coalfall reply: delete the last third of the segments but keep `end` (`segment-spans-lines`); repeat segments 5 to 9 after segment 9 (`anchor-not-found`); drop `end` (`end-missing`); delete every second segment inside one line (`too-few-segments`); an empty `start` (`empty-anchor`); an anchor that begins mid-word (`anchor-mid-word`); an anchor whose words recur inside its own segment (`anchor-ambiguous`); a first anchor that skips the opening sentence (`leading-gap`).
  - `stage2CompactSchema` rejects an entry carrying `text`, `id` or `chapterId` (strict).
  - Mutations that must turn the test red: move the cursor to the anchor's start plus one instead of its end; remove V6.
  - `npm --prefix server run test -- src/analyzer/stage2-compact.test.ts` and `npm --prefix server run test -- src/analyzer/dialogue-structure` pass; `npm run typecheck` passes.
- **Not in scope:** any caller of the new function; the skill; the knob; any change to how the aligner matches.

### Task 2. Compact skill and prompt registration

*Benefit (technical):* the model is told the shape in words, so compact works where no grammar is enforced (Gemini JSON mode, an OpenAI-compatible endpoint with structured output off).

- **What:** the compact skill file; skill name `per_chapter_stage2_compact`; registry prompt `prompt.sentenceAttributionCompact`.
- **Files:** `skills/audiobook-sentence-attribution-compact.md` (new); `server/src/analyzer/runner/prompt.ts:18-40` (`SKILL_FILES`) and `:46-52` (`SKILL_TO_PROMPT_ID`); `server/src/config/registry.ts` (new prompt entry after the `prompt.sentenceAttribution` entry at `:1252-1261`); `server/src/analyzer/runner/stage2-compact-skill.test.ts` (new); `server/src/config/prompts.test.ts` (one read of the new id, beside `:43-46`).
- **Acceptance:**
  - The "Emotion delivery", "Attribution heuristics" and "Splitting dialogue from narrative tags" sections are byte-identical between the two skill files.
  - The compact skill's JSON example parses under `stage2CompactSchema`, and no line of the compact skill asks for `text`, `id` or `chapterId`.
  - `readPrompt('prompt.sentenceAttributionCompact')` returns the shipped file with `isForked: false`.
  - Mutations: change one word in the compact skill's "Splitting" section; add `"text"` to the compact example.
  - `npm --prefix server run test -- src/analyzer/runner/stage2-compact-skill.test.ts src/config` passes; `npm run config:check` passes.
- **Not in scope:** sending the skill to any model; changing a word of the existing skill; the fork-skip rule (task 4).

### Task 3. Analyzer plumbing

*Benefit (architectural):* every engine and the fallback chain reach the new shape through the one runner, with no per-engine code.

- **What:** optional `runStage2ChapterCompact` on `Analyzer`; its implementation in `TransportAnalyzer`; the `withEndpointId` wrapper in `OpenAIAnalyzer`; forwarders in `FallbackAnalyzer` and the lazy proxy; `stage2CompactHandoffKey` and the two new `HandoffKey` forms; `stage2CompactSchema` in `STAGE_GRAMMAR_SCHEMAS` so the model Test action covers it.
- **Files:** `server/src/analyzer/types.ts` (after `:96-101`); `server/src/analyzer/runner/transport-analyzer.ts` (after `:51-63`); `server/src/analyzer/openai.ts` (after `:100-102`); `server/src/analyzer/index.ts:311` and `:437-440`; `server/src/handoff/protocol.ts:35-45` and `:61-63`; `server/src/analyzer/capabilities.ts:97-106`; tests: `server/src/analyzer/runner/transport-analyzer.compact.test.ts` (new), `server/src/analyzer/fallback.test.ts`, `server/src/analyzer/openai-analyzer.test.ts`, `server/src/analyzer/runner/schema-adapters.test.ts` (`:30` map and its snapshot), `server/src/analyzer/capabilities.test.ts` (`:40`, "exactly the eight grammar schemas" becomes nine).
- **Acceptance:**
  - The compact call sends skill `per_chapter_stage2_compact`, `stage2CompactSchema` as both grammar and validation schema, and key `2c-ch{n}` (or `2c-ch{n}-c{seq}` when `stage2CallSeq` is set).
  - The full-text call's key, skill and schema are unchanged (the existing tests stay green untouched).
  - With the primary unreachable, a compact call lands on the fallback analyzer's compact method. With a fallback that has no compact method, the forwarder reports "not available" in the way the seam can read (it does not call the full-text method on its own).
  - An `OpenAIAnalyzer` compact call carries its endpoint id.
  - The Gemini schema adapter drops nothing from the compact schema (snapshot).
  - Mutations: make the `FallbackAnalyzer` forwarder call `runStage2Chapter`; pass `stage2ChapterSchema` as the compact grammar; build the compact key with `stage2HandoffKey`.
  - `npm --prefix server run test -- src/analyzer src/handoff` passes; `npm --prefix server run test:slow -- src/analyzer/gemini.test.ts` passes; `npm run typecheck` passes.
- **Not in scope:** calling the new method from the route; any per-engine prompt or payload change; the rate limiter (the compact call goes through the same runner and limiter as every stage call).

### Task 4. The knob and the seam

*Benefit (user):* the faster path exists and can be switched on, and a bad reply costs time, never a wrong voice.

- **What:** the registry entry with options `full | compact` (task 6 adds `shadow`), default `full`; the compact path with per-call fallback in `callForBody`; the forked-prompt skip with its log line; the streamed counter also counts `"who":`.
- **Files:** `server/src/config/registry.ts` (new entry in the `analyzer-chunking` block, after `analyzer.stage2.coverageRetries` at `:212-221`); `server/.env.example` (by `npm run config:sync`); `server/src/routes/analysis.ts:3745-3775` (the seam) and the top of `attributeChapterStage2` (`:3654`) for the fork check; `server/src/analyzer/sentence-progress.ts:22-25`; tests: `server/src/routes/analysis.stage2-compact.test.ts` (new), `server/src/analyzer/sentence-progress.test.ts` (`:17-27`), `server/src/config/registry.test.ts`.
- **Acceptance** (the route test drives the real `attributeChapterStage2` on Coalfall Chapter One with a test-double analyzer):
  - Knob `compact`, good compact reply: the result is the fixture's sentences and the full-text method is never called.
  - Knob `compact`, a reply truncated but still carrying `end`: exactly one full-text call for the same span, its result returned, and one `fallback reason=segment-spans-lines` log line.
  - Knob `compact`, `AnalyzerInvalidOutputError` from the compact call: one full-text call, as above.
  - Knob `compact`, `AnalyzerTruncatedError` from the compact call: it reaches the chunker's re-split and no full-text fallback call is made for that span (invariant 7).
  - Knob `compact`, analyzer with no compact method: full-text call, no error.
  - Knob `compact`, `prompt.sentenceAttribution` forked: the compact method is never called and the skip line is logged once for the chapter (decision 3).
  - Knob `full`: the compact method is never called and the prompt and handoff key equal a snapshot taken before this task's change (invariant 2).
  - A knob change between two calls of one chapter applies to the second call.
  - `countStreamedSentences` counts `"who":` entries and still counts `"characterId":` ones.
  - Mutations: return the rebuilt sentences when `ok` is false; catch `AnalyzerTruncatedError` in the fallback branch; read the knob once per job instead of per call; drop the fork check.
  - `npm --prefix server run test -- src/routes/analysis.stage2-compact.test.ts src/analyzer/sentence-progress.test.ts src/config` passes; `npm run config:check` passes; `npm run typecheck` passes.
- **Not in scope:** `shadow`; chunk-budget changes; any change to `runStage2ChapterChunked` or the coverage guard; the frontend (the settings row needs no code); changing the default.

### Task 5. Structure-engine and guard regression on rebuilt text

*Benefit (technical):* shows the downstream jobs (J5 to J8) really are unaffected, on the fixtures that already pin them.

- **What:** tests only. Run the existing Russian dash fixture through the compact path and compare with the full-text run.
- **Files:** `server/src/routes/analysis.structure-fixture.test.ts` (the mock at `:115`, the cases from `:161`); `server/src/__fixtures__/the-coalfall-commission.ru-dash.md` is read, not changed.
- **Acceptance:**
  - The fixture's deliberately wrong attribution, converted with `toCompact` and run with the knob at `compact`, yields the same corrections, flags and `alignedPct` as the full-text run of the same attribution.
  - A compact reply that gives every dash line to `narrator` still fails the guard as a dialogue collapse and is retried (invariant 5).
  - Scene-break flags and the narrator default on the compact result equal those on the full-text result.
  - Mutation: skip `validateStage2Coverage` when the result came from compact.
  - `npm --prefix server run test -- src/routes/analysis.structure-fixture.test.ts` passes.
- **Not in scope:** production code. If a case fails because of a real defect in tasks 1 to 4, the implementer reports it and does not widen this commit; the fix is dispatched separately per the repo's incidental-findings rule.

### Task 6. Shadow mode

*Benefit (technical):* turns every estimate in this plan into a measurement on the operator's own books before anything changes for them.

- **What:** add `shadow` to the knob's options; the `shadow` branch at the seam (both calls made, full-text result returned); the pure comparison function; one JSON record per call written beside the handoff forensics; one summary line per chapter in the analysis log.
- **Files:** `server/src/config/registry.ts` (the entry from task 4) and `server/.env.example` (by `config:sync`); `server/src/routes/analysis.ts:3745-3775`; `server/src/analyzer/stage2-compact-compare.ts` (new); `server/src/handoff/protocol.ts` (a path helper for the record, beside `inboxPath` at `:70`); tests: `server/src/analyzer/stage2-compact-compare.test.ts` (new), `server/src/routes/analysis.stage2-compact.test.ts`.
- **Acceptance:**
  - On Coalfall, identical attributions give 100% boundary and speaker agreement.
  - Moving one speaker gives the exact expected character share.
  - A full-text fixture with one sentence removed reports that sentence's text under "words newly spoken".
  - In `shadow`, the route returns the full-text result even when the compact reply is valid and different.
  - In `shadow`, a compact call that throws anything (including truncation) is recorded and never fails or re-splits the chapter; only the full-text call's errors propagate.
  - The record is written under the compact call's key and holds the verdict, the reject reason, the three comparison figures, and output tokens and generation time for each call when the transport reports them.
  - Mutations: return the compact result in shadow mode; compute speaker agreement per sentence instead of per character; let a shadow compact error propagate.
  - `npm --prefix server run test -- src/analyzer/stage2-compact-compare.test.ts src/routes/analysis.stage2-compact.test.ts src/config` passes; `npm run config:check` passes.
- **Not in scope:** a UI for the records; aggregating records across a book (the on-box run sheet does that by hand or with a throwaway script); calibrating V8 or the anchor length.

### Task 7. Docs and bookkeeping (adds the on-box rows)

*Benefit (user):* the operator can find the switch, and the owed acceptance is recorded where it will be run.

- **What:** the two on-box register rows and their run sheet; the two release-notes entries; the wiki row for the new setting; this plan's Ship notes are left for the default-change PR.
- **Files:** `docs/testing/onbox-acceptance-register.md` (a Group B row from the marker at `:975`, currently `B111`; a Group E row from the marker at `:1130`, currently `E123`; both markers bumped; the Group B and Group E counts and the owed total at `:57-73`); `docs/testing/2366-stage2-compact-onbox-acceptance.md` (new run sheet); `docs/testing/onbox-acceptance-register-live-view.html` (rows added by hand, figures by `npm run register:build`); `docs/release-notes-next.md`; `RELEASE_NOTES.md`; `docs/wiki/Advanced-Settings.md` (one row in "2. Analyzer chunking & truncation guards", `:130`); `docs/features/INDEX.md` (this plan's entry).
- **Acceptance:**
  - `npm run check:onbox-register`, `npm run register:build`, `npm run config:check` and `npm run check:plan-numbers` pass.
  - Each row states what to observe, the setup and where the criteria live, in the register's Owed / Setup / Criteria shape, with the text under "On-box acceptance" below.
  - The row IDs are read from the markers at the time of the commit, not copied from this plan.
- **Not in scope:** publishing the live view to its artifact URL (the shipping thread does that, with `--against-published`); running either row; `npm run wiki:sync`.

### Not a task here

- **The default change.** A separate PR after both on-box rows pass (decision 4, "Rollout" step 4).
- **A deterministic strip of unwanted text.** Only if the shadow records show a real class (decision 2); then its own issue.
- **Raising the stage-2 chunk budget** once compact is the default (output no longer scales with input, so S2's 0.3 fraction is conservative). Blocked on the fallback needing the full-text budget.
- **Shape F (anchored runs) or D (server pre-split)**, judged with the shadow records.

## Test plan

### Automated coverage

Listed per task above. All are Vitest server tests in the main battery (`npm run test:server`); no model, sidecar or network is used. No frontend behaviour changes beyond a registry-rendered settings row, so no Playwright spec is owed.

### Manual acceptance walkthrough

Steps 2 to 4 need a real local model, so they are part of the Group B row, not something to check in the PR.

1. Advanced settings → "Analyzer chunking & truncation guards": the "Stage-2 output shape" row shows `full`.
2. Set it to `compact`, analyse the Coalfall sample book on the local analyzer. The analysing view's "Attributed ~N" counter moves during each chapter. The log shows no `fallback` line for a clean run.
3. Open the manuscript view: sentence rows, speakers and scene breaks look as they do after a `full` run of the same book.
4. Set the knob back to `full` and re-analyse one chapter: the log shows no `stage2-compact` line.

### On-box acceptance (owed; the rows are added by task 7)

Neither row can be run by an agent task: each needs a real model. Row IDs are taken from the register's `next-id` markers by task 7 (currently `B111` and `E123`). Both rows must pass before the default-change PR.

**Group B row (local analyzer, no TTS sidecar).**
*Compact stage-2 output on a real local model (#2366).* Only a real model can show whether its anchors are locatable and how much time the shape saves.
Owed:
- Control: analyse three chapters of *Ночной дозор* (include chapter 8 and one chapter over 100,000 characters) twice in `full`. Record speaker agreement between the two runs per chapter.
- `shadow` on the same three chapters and on *The Coalfall Commission*. Record per chapter: validation pass rate, reject reasons, boundary agreement, speaker agreement, words newly spoken (the count, and the text grouped by kind: heading, epigraph, bracketed tag, import residue, ordinary prose), output tokens and generation seconds for each shape.
- `compact` on the same chapters. Record wall clock per chapter, the count of `fallback` log lines, and the narrator share against the `full` run. Run the manual walkthrough's steps 2 to 4.
- From the shadow records: the segment-count ratio of validated calls (to set V8) and the share of `anchor-ambiguous` and `anchor-not-found` rejects (to judge the four-word anchor).
- With `prompt.sentenceAttribution` forked and the knob at `compact`: the skip line appears and no `2c-ch*` handoff file is written.
- Pass: speaker agreement in shadow is no more than one point below the control; at least 90% of calls validate; generation time per validated call is at least 45% lower; no chapter's narrator share moves by more than two points. The "words newly spoken" list is a report for the owner (decision 2), not a pass bar.
Setup: the eGPU box, local analyzer at its usual context size (model recorded), structure engine on, `allowCloudFallback` off. Criteria: this plan, "Shadow mode" and "Rollout"; run sheet `docs/testing/2366-stage2-compact-onbox-acceptance.md`.

**Group E row (no GPU; a Gemini API key).**
*Compact stage-2 output on Gemini (#2366).*
Owed:
- `shadow` then `compact` on *The Coalfall Commission* and one *Ночной дозор* chapter, with `analyzer.gemini.structuredOutput` at its default `json` and again at `schema`.
- Record the same figures as the local row, plus billed output tokens and any `RECITATION` block in either shape.
- Pass: the same agreement and validation bars; output tokens at least 45% lower; no new block reason.
Setup: any machine, a Gemini key, the analyzer engine set to Gemini. Criteria: as the Group B row.

## Out of scope

- Changing who segments (shapes D, E, F).
- Chunk-budget changes.
- The emotion, instruct, script-review and stage-1 passes.
- A roster-legality filter on `who` (today's `reconcileSentenceCharacterIds` path is unchanged).
- Any change to stored sentences, the analysis cache version, or `openapi.yaml`.
- The aligner's own known residuals (`aligner.ts:377-385`, `:417-429`).
- Changing the default (a later PR).

## Self-check: what this plan has not verified

Every `file:line` above was read against `main` at `a773c610` on 2026-12-04. The following are assumptions not confirmed in code or by measurement:

1. **Token shares.** Finding 2's 36 to 53% and every per-entry figure are bounds and hand counts. No tokenizer was run, and whether the skill was prompt-cached in the measured call is unknown.
2. **Entry count of the measured call** (about 330) is inferred.
3. **A model can copy four words more reliably than a whole sentence.** Plausible, unmeasured. If local models mangle anchors often, the fallback rate eats the saving. Shadow mode measures it.
4. **Body line structure.** V6 treats a line break as a paragraph boundary, matching the structure parser's fixtures and `sourceSpeechHalfCount`. A source whose paragraphs are hard-wrapped across lines would fail V6 on every call and always fall back. Safe, but no saving. Not checked against the PDF and MOBI parsers.
5. **What the 0.65 to 1.0 coverage of healthy chapters consists of.** If the model was dropping headings, epigraphs or import residue, compact will speak them. Decision 2 accepts this pending the shadow records.
6. **Bracketed `[tags]` in the source.** The skill tells the model to strip them from `text`. Rebuilt text keeps them. `stripAudioTags` removes only a closed vocabulary at synthesis (`server/src/tts/text-normalize.ts:160-165`); other bracketed text would now be spoken where the model used to delete it. The Group B row reports them as their own kind.
7. **Single-word keys cost one token each** on the local and Gemini tokenizers.
8. **Structured decoding accepts the compact schema** on Ollama, llama.cpp and Gemini `schema` mode. It uses only strings, numbers, an enum and optional fields, like the existing emotion schema, but it was not sent to a server. The Group E row covers Gemini `schema`; the Group B row covers the local grammar.
9. **Model ids on the single-call path.** Today they are "untouched" (`stage2-chunk.ts:489`); compact assigns 1..N. No consumer between the seam and the routes' `chapterId` stamp was found that needs model-chosen ids, but the search was by reading, not by test.
10. **V8's 0.6 and the four-word anchor** are starting values with no calibration behind them.
11. **`buildNormalizedMap` drops combining marks and folds `ё`.** An anchor that differs from the source only in those ways will bind. That is intended, and matches alignment today, but it means an anchor is not a byte-exact proof.
12. **How `FallbackAnalyzer.route` treats an optional method.** `runNonStoryClassification` is the precedent (`server/src/analyzer/index.ts:316` calls it with `!`), but its fallback forwarding was not read line by line. Task 3's acceptance pins the behaviour either way.
13. **Adding a ninth grammar schema does not change `largestStageSchema`** (`server/src/analyzer/capabilities.test.ts:29`). The compact schema is smaller than `stage2ChapterSchema`, so it should not, but it was not computed.

## Ship notes

(Filled in when status flips to `stable`, by the default-change PR.)
