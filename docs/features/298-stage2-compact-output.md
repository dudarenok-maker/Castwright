---
status: draft
shipped: null
owner: null
---

# Compact stage-2 output: anchored segments, text rebuilt from the source (#2366)

> Status: draft (design pass only; no product code in this PR)
> Key files: `server/src/routes/analysis.ts` (`attributeChapterStage2`), `server/src/analyzer/stage2-chunk.ts`, `server/src/analyzer/stage2-coverage.ts`, `server/src/analyzer/dialogue-structure/aligner.ts`, `server/src/handoff/schemas.ts`, `server/src/analyzer/runner/transport-analyzer.ts`, `skills/audiobook-sentence-attribution.md`
> URL surface: none (analysis pipeline; one new row in Settings → Server configuration)
> OpenAPI ops: none. `Sentence` in `openapi.yaml` is unchanged.
> Issue: [#2366](https://github.com/dudarenok-maker/Castwright/issues/2366)

## Summary

Stage 2 asks the model for one JSON entry per sentence **including the sentence's full text**, so annotating a book means regenerating it. On the one measured call (issue #2366, local `qwen36-cw-iq4-32k`, *Ночной дозор*) the model wrote 13,720 output tokens against 7,910 input, and generation was 99.1% of the call.

This plan recommends a second, opt-in output shape. The model still decides where each sentence starts and who speaks it, but returns only the speaker and the **first few words** of each sentence (an anchor). The server finds each anchor in the chapter text it already holds and cuts the sentence text out of the **source**. Nothing downstream changes, because the server hands on the same `SentenceOutput[]` it does today. When an answer cannot be located exactly, in order, that one call is repeated in today's full-text shape.

The model never returns a sentence number in the new shape, so there is no index that can drift.

## Benefit / Rationale

- **User:** a local analysis of a long book finishes in roughly half the time or less (estimate below). Every spoken word is the manuscript's own text; the model can no longer paraphrase, drop a dash, or swap `ё` for `е` in what gets read aloud.
- **Technical:** output tokens per stage-2 call fall by an estimated 55 to 65% (range and method in "Token estimates"). On Gemini the same cut is billed output tokens, and the reply recites at most four words per sentence instead of the whole chapter.
- **Architectural:** the text a book is rendered from stops depending on a model copying it correctly. The coverage question changes from "did roughly the right number of words come back" to "did every anchor land, in order, with no line skipped".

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

The coverage floor is 0.6 because "healthy chapters measured 0.65–1.0 against their prose" (`server/src/analyzer/stage2-coverage.ts:40-46`). Words the model leaves out of `text` are never synthesised. Rebuilding text from the source brings them back. See owner decision 2.

## Every job `text` does today

"Seam" is the point where a stage-2 reply becomes `SentenceOutput[]`: the `callForBody` closure in `attributeChapterStage2` (`server/src/routes/analysis.ts:3745-3775`).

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
| J12 | **Stored and public shape**: `text` is required | `server/src/handoff/schemas.ts:124-129`; `openapi.yaml:9733-9736` | after |
| J13 | **Later passes and the eval harness** read stored text | `server/src/handoff/schemas.ts:176-192` (emotion pass), `server/src/analyzer/attribution-eval/capture.ts:12-16`, `diff-runs.ts:5-15` | after |

Three things depend on the reply's shape without reading `text`:

| # | Dependency | Where |
|---|---|---|
| S1 | Live "Attributed ~N" counter counts `"characterId":` in the stream | `server/src/analyzer/sentence-progress.ts:22-25`, used at `analysis.ts:7783` |
| S2 | Chunk budgets assume output is about the size of input | `server/src/analyzer/stage2-chunk.ts:42-47`, `:49-69`; `server/src/config/registry.ts:137` |
| S3 | The skill is user-forkable, and a fork describes the full-text shape | `server/src/analyzer/runner/prompt.ts:46-52`; `server/src/config/registry.ts:1249-1257`; `server/src/config/prompts.ts:70-83` |

**The design consequence.** If the server rebuilds `text` at the seam, J2 and J6 to J13 are untouched: they receive the same type with exact source text. Only J1 and J3 to J5 need an answer, plus S1 to S3.

## Candidate shapes

Token figures are estimates against the measured call, built from finding 2 and hand counts of the JSON. Shadow mode (task 6) replaces them with measurements.

| | Shape | Estimated output cut | Who segments |
|---|---|---|---|
| A | **Ids only**, `{id, characterId}`, no server list | n/a | nobody |
| B-plain | **Anchor per sentence**, keys unchanged: `{characterId, start, confidence}` | 35 to 45% | model |
| **B-trim** | **Anchor per sentence, trimmed envelope**: `{who, start}` plus `confidence` only when low. **Recommended** | **55 to 65%** | model |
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
| D | **replaced** by `parseChapterStructure` spans; unproven against real chapters; no quote/tag split for a language without a conventions table (`dialogue-structure/lang/index.ts:14-17` covers en, ru, es, fr, de, ja, zh) | exact | strongest: every id 1..N answered exactly once | unchanged | model writes unit k+1's speaker under id k; needs its own detector | a segmentation regression across every newly analysed book, in attribution, guard and audio at once |
| E | as D | exact | ranges must tile 1..N | unchanged | an off-by-one `to` shifts every later boundary | as D, plus systematic shift |
| F | sentence split moves to a server regex (`sentence-progress.ts:10-14`, `stage2-chunk.ts:196-233`) | exact | strongest of the anchor shapes: every line start must be an anchor | unchanged | none | sentence boundaries change for every book ("Dr. Smith"); per-sentence confidence and emotion become per-run |
| G | either | exact | **blind**: a reply cut short reads as "the rest is narrator" | partly, collapse check only | n/a | silent dialogue-to-narrator. Rejected |
| H | unchanged | model copy | today's guard | today's | none | none; cost stays |

Why B-trim over D: D is the cleaner end state and the previous exploration said so, but it replaces the model's segmentation with a parser nobody has compared against real chapters, and it removes the quote/tag split for unsupported languages. That comparison cannot be done by reading code. B-trim keeps today's segmentation for every language, including those with no conventions table, and its shadow mode records exactly the data needed to judge D and F later (how often the model's boundaries coincide with the parser's spans).

## Recommended design (B-trim)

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
- `confidence`: optional. The model writes it only when below 0.75; the server fills 0.9 when it is absent. The 0.75 "Low confidence" line is unchanged, and the structure engine already replaces model confidence with a derived one on aligned sentences (`server/src/analyzer/dialogue-structure/cross-examine.ts:8`).
- `emotion`: optional, as today.
- `end`: the last four words of the section. The model's statement that it reached the end.
- No `id`, no `chapterId`, no `text`. The server numbers segments 1..N in array order, and the routes already stamp `chapterId` themselves (`analysis.ts:7993`, `:10496`).

A new zod schema `stage2CompactSchema` (strict) sits beside `stage2Schema` in `server/src/handoff/schemas.ts`. It is used for structured decoding and for validation on every engine. It must also work with no grammar at all: Gemini defaults to JSON mode without a schema (`server/src/config/registry.ts:91-98`), and every reply is validated and retried once regardless (`server/src/analyzer/runner/stage-runner.ts:86-115`).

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
| V8 | segment count is at least 0.6 of `countSentencesHeuristic(body)` (`sentence-progress.ts:10-14`). The 0.6 is a starting value to be calibrated in shadow mode before the default changes | `too-few-segments` |

A segment's text is the raw body slice from its anchor to the next anchor, trimmed. The last segment runs to the end of the body. Segments tile the body by construction, so no word can be lost or repeated.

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

The method is optional on `Analyzer`, like `runNonStoryClassification` (`server/src/analyzer/types.ts:152`). An analyzer or test double without it runs full-text. `FallbackAnalyzer` (`server/src/analyzer/index.ts:437-440`) and the lazy proxy (`:311`) forward it, so the local-to-Gemini fallback keeps working.

Chunk budgets stay sized for the full-text shape in this plan. A fallback re-runs the same span in full text, so the span must still fit that shape.

### The prompt

A second skill file, `skills/audiobook-sentence-attribution-compact.md`, registered as `prompt.sentenceAttributionCompact` and as skill name `per_chapter_stage2_compact`. It is the current skill with the "What to produce" example, the `text`/`id`/`chapterId` rules and the confidence instruction rewritten for the compact shape. The "Attribution heuristics", "Splitting dialogue from narrative tags" and "Emotion delivery" sections stay word for word, pinned by a drift-guard test (the pattern used for the two rule blocks at `analysis.ts:3382-3390`).

If the operator has forked `prompt.sentenceAttribution` (`readPrompt(...).isForked`, `prompts.ts:60-83`), compact mode is skipped for that run with one log line, because their edits are not in the compact skill. See owner decision 4.

### The knob

`analyzer.stage2.outputShape`, enum `full | shadow | compact`, default `full`, env `STAGE2_OUTPUT_SHAPE`, group `analyzer-chunking`, `apply: 'live'`, `risk: 'medium'`. Wiring owed in the same PR as the knob, per CLAUDE.md's "a knob that landed without its wiring":

- the registry entry in `server/src/config/registry.ts` with help text that names the fallback;
- `npm run config:sync` so `server/.env.example` carries it (`npm run config:check` fails otherwise);
- its row in Settings → Server configuration (the page renders registry groups; the implementer confirms the row appears, and adds it by hand if that page turns out not to be registry-driven);
- the read at the seam through `configValue`, once per call, so a live change applies to the next call.

### Shadow mode

`shadow` runs both shapes for every call. The full-text result is the one used. The compact reply is rebuilt and compared, and one JSON record per call is written next to the handoff forensics:

- validation verdict and reject reason;
- **boundary agreement**: share of the full-text sentences' start offsets (from `locateSentenceRanges`, `aligner.ts:658-675`) that are also compact boundaries;
- **speaker agreement**: share of body characters carrying the same `characterId` in both;
- **words newly spoken**: body words present in the compact result and absent from the full-text one (finding 4);
- output tokens and generation time for each call (Ollama `evalCount`/`evalDuration`, `server/src/analyzer/analyzer-eval-stats.ts:12-19`; other transports `usage.outputTokens`, `server/src/analyzer/runner/transport.ts:96`).

Shadow doubles the cost of a run. It is a measurement mode, never a default.

Two full-text runs of the same chapter also disagree with each other. The on-box protocol therefore measures that control first, and judges compact against it, not against 100%.

### Rollout

1. Ship everything with the default `full`. Behaviour for every existing install is byte-identical.
2. Run the two on-box rows below in `shadow`, then in `compact`.
3. Calibrate V8 and the anchor length from the shadow records.
4. Change the default in a separate one-line PR, only after the owner has seen the numbers (owner decision 5).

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

- **New seams:** `analyzer/stage2-compact.ts` (pure); the optional `Analyzer.runStage2ChapterCompact`; `stage2CompactSchema`; the `analyzer.stage2.outputShape` knob; the `prompt.sentenceAttributionCompact` prompt.
- **Invariants preserved:** OpenAPI stays the type source of truth and `Sentence` does not change. `SentenceOutput` with required `text` remains the only shape past the seam. No new `server/src/gpu/` import edge. No write to `cast.json` or `state.json` is added or moved.
- **Migration:** none. The analysis cache, `manuscript-edits.json` and every stored sentence keep today's shape. A cached chapter is reused whichever shape produced it.
- **Reversibility:** the knob. With `full`, the new code is not reached.

## Invariants to preserve

1. Everything after the seam receives `SentenceOutput[]` with non-empty `text` (`server/src/handoff/schemas.ts:124-162`).
2. With the knob at `full`, stage-2 prompts, requests and handoff filenames are byte-identical to before this plan (`analysis.ts:3745-3775`, `stage2-chunk.ts:521-532`).
3. A compact reply is never partly used. It is accepted whole or discarded whole.
4. Rebuilt segments tile the body: joining them in order, with the whitespace between, reproduces every attributable word of the body exactly once.
5. `validateStage2Coverage` still runs on every accepted result, compact or not (`stage2-coverage.ts:696`, `stage2-chunk.ts:476-481`).
6. The model's reply carries no sentence index in the compact shape, and no code path trusts one.
7. Truncation (`AnalyzerTruncatedError`) still reaches the chunker's re-split and never triggers a full-text fallback.
8. The compact and full skills share their attribution, splitting and emotion sections word for word.

## Task breakdown

Each task is one commit. The fixture is `server/src/__fixtures__/the-coalfall-commission.md`, Chapter One (`:9` onward), with a new committed full-text attribution of that chapter at `server/src/analyzer/__fixtures__/stage2-compact/coalfall-ch1.full.json` and a test helper `toCompact(full, words)` that derives the compact reply from it.

1. **Schema and the rebuild function.** `stage2CompactSchema` in `handoff/schemas.ts`; `analyzer/stage2-compact.ts` with `rehydrateCompactStage2` and V1 to V8; export `buildNormalizedMap` from `aligner.ts` (no behaviour change there). Commit the Coalfall full-text fixture.
   *Benefit (technical):* the whole safety argument lives in one pure, exhaustively testable function before any model is involved.
   *Test:* `server/src/analyzer/stage2-compact.test.ts`. Round trip: `rehydrate(body, toCompact(full, 4))` returns the fixture's speakers and texts, and the texts tile the body (invariant 4). One case per reject reason, each built by damaging the Coalfall reply: delete the last third of the segments but keep `end` (`segment-spans-lines`); repeat segments 5 to 9 after segment 9 (`anchor-not-found`); drop `end` (`end-missing`); delete every second segment inside one line (`too-few-segments`).
   *Mutation that must turn it red:* move the cursor to the anchor's start plus one instead of its end (the repeated-anchor case passes wrongly); remove V6 (the truncated reply is accepted and the last segment swallows the chapter).

2. **Compact skill and prompt registration.** The new skill file, `prompt.sentenceAttributionCompact` in the registry, `per_chapter_stage2_compact` in `SKILL_FILES` and `SKILL_TO_PROMPT_ID`.
   *Benefit (technical):* the model is told the shape in words, so compact works where no grammar is enforced (Gemini JSON mode, an OpenAI-compatible endpoint with structured output off).
   *Test:* `server/src/analyzer/runner/stage2-compact-skill.test.ts` asserts the three shared sections are identical between the two skill files and that the compact skill's JSON example parses under `stage2CompactSchema`; `server/src/config/prompts.test.ts` gains a read of the new id.
   *Mutation:* change one word in the compact skill's "Splitting" section; add `"text"` to the compact example.

3. **Analyzer plumbing.** Optional `runStage2ChapterCompact` on `Analyzer`; implementation in `TransportAnalyzer`; forwarders in `FallbackAnalyzer` and the lazy proxy; `stage2CompactSchema` added to `STAGE_GRAMMAR_SCHEMAS` (`server/src/analyzer/capabilities.ts:97-106`) so the model Test action covers it.
   *Benefit (architectural):* both engines and the fallback chain reach the new shape through the one runner, with no per-engine code.
   *Test:* `server/src/analyzer/runner/transport-analyzer.compact.test.ts` asserts the compact call sends the compact skill and schema under the same handoff key rule as full; `server/src/analyzer/fallback.test.ts` gains a case where the primary is unreachable and the compact call lands on the fallback; `server/src/analyzer/runner/schema-adapters.test.ts` asserts the Gemini adapter drops nothing from the compact schema.
   *Mutation:* make the forwarder call `runStage2Chapter`; pass the full schema as the compact grammar.

4. **The knob and the seam.** Registry entry and `config:sync`; the compact path with per-call fallback in `callForBody`; the forked-prompt skip; `countStreamedSentences` also counts `"who":`.
   *Benefit (user):* the faster path exists and can be switched on, and a bad reply costs time, never a wrong voice.
   *Test:* `server/src/routes/analysis.stage2-compact.test.ts` drives the real `attributeChapterStage2` on Coalfall Chapter One with a mocked analyzer: a good compact reply yields the fixture's sentences and no full-text call; a truncated-with-`end` reply yields exactly one full-text call for the same span and the full result; a truncation error from the compact call reaches the chunker with no full-text call; with the knob at `full` the mock's compact method is never called and the prompt equals today's snapshot. `server/src/analyzer/sentence-progress.test.ts` covers the new marker. `server/src/config/registry.test.ts` covers the key and env name.
   *Mutation:* return the rebuilt sentences when `ok` is false; catch `AnalyzerTruncatedError` in the fallback branch; read the knob once per job instead of per call.

5. **Structure-engine and guard regression on rebuilt text.** No production change expected; this task proves J5 to J8 on compact output and fixes whatever it finds.
   *Benefit (technical):* shows the downstream jobs really are unaffected, on the fixtures that already pin them.
   *Test:* extend `server/src/routes/analysis.structure-fixture.test.ts` (the Russian dash fixture, `the-coalfall-commission.ru-dash.md`) to run its deliberately wrong attribution through the compact path, and assert the same corrections, flags and `alignedPct` as the full-text run; a compact reply that gives every dash line to `narrator` still fails the guard as a dialogue collapse.
   *Mutation:* skip `validateStage2Coverage` when the result came from compact.

6. **Shadow mode.** The `shadow` branch, the comparison record, and a line in the analysis log per chapter.
   *Benefit (technical):* turns every estimate in this plan into a measurement on the operator's own books before anything changes for them.
   *Test:* `server/src/analyzer/stage2-compact-compare.test.ts` on Coalfall: identical attributions give 100% boundary and speaker agreement; moving one speaker gives the exact expected character share; a full-text fixture with one sentence removed reports that sentence under "words newly spoken". A route test asserts shadow returns the full-text result even when the compact reply is valid and different.
   *Mutation:* return the compact result in shadow mode; compute speaker agreement per sentence instead of per character.

7. **Docs and bookkeeping.** This plan's status, the two release-notes entries, the two on-box register rows with the run sheet `docs/testing/2366-stage2-compact-onbox-acceptance.md`, the live view, and a wiki line for the new setting.
   *Benefit (user):* the operator can find the switch, and the owed acceptance is recorded where it will be run.
   *Test:* `npm run check:onbox-register`, `npm run config:check`, `npm run check:plan-numbers`.

8. **Default change (separate PR, after on-box results).** One registry line and the release note.
   *Benefit (user):* everyone gets the faster analysis without finding a setting.
   *Test:* the registry default test; the `full`-is-byte-identical test in task 4 moves to an explicit override.

### Nice to have, not in this plan

- Raising the stage-2 chunk budget once compact is the default (output no longer scales with input, so S2's 0.3 fraction is conservative). Blocked on the fallback needing the full-text budget.
- Shape F (anchored runs) or D (server pre-split), judged with the shadow records.

## Test plan

### Automated coverage

Listed per task above. All are Vitest server tests; no model, sidecar or network is used. No frontend behaviour changes beyond a registry-rendered settings row, so no Playwright spec is owed.

### Manual acceptance walkthrough

1. Settings → Server configuration → "Analyzer chunking & truncation guards": the "Stage-2 output shape" row shows `full`.
2. Set it to `compact`, analyse the Coalfall sample book on the local analyzer. The analysing view's "Attributed ~N" counter moves during each chapter. The log shows no `fallback` line for a clean run.
3. Open the manuscript view: sentence rows, speakers and scene breaks look as they do after a `full` run of the same book.
4. Set the knob back to `full` and re-analyse one chapter: the log shows no `stage2-compact` line.

### On-box acceptance (owed; recorded in the PR that ships task 4)

Row IDs are taken from the register's `next-id` markers by that PR. Proposed text:

**Local analyzer row (Group B: local Ollama or llama.cpp analyzer, no TTS sidecar).**
*Compact stage-2 output on a real local model (#2366).* Only a real model can show whether its anchors are locatable and how much time the shape saves.
Owed:
- Control: analyse three chapters of *Ночной дозор* (include chapter 8 and one chapter over 100,000 characters) twice in `full`. Record speaker agreement between the two runs per chapter.
- `shadow` on the same three chapters and on *The Coalfall Commission*. Record per chapter: validation pass rate, reject reasons, boundary agreement, speaker agreement, words newly spoken, output tokens and generation seconds for each shape.
- `compact` on the same chapters. Record wall clock per chapter, the count of `fallback` log lines, and the narrator share against the `full` run.
- Pass: speaker agreement in shadow is no more than one point below the control; at least 90% of calls validate; generation time per validated call is at least 45% lower; no chapter's narrator share moves by more than two points.
Setup: the eGPU box, local analyzer at its usual context size, structure engine on. Criteria: this plan, "Shadow mode" and "Rollout".

**Gemini row (same group; needs a `GEMINI_API_KEY` from the primary checkout).**
*Compact stage-2 output on Gemini (#2366).*
Owed:
- `shadow` then `compact` on *The Coalfall Commission* and one *Ночной дозор* chapter, with `analyzer.gemini.structuredOutput` at its default `json` and again at `schema`.
- Record the same figures as the local row, plus billed output tokens and any `RECITATION` block in either shape.
- Pass: the same agreement and validation bars; output tokens at least 45% lower; no new block reason.

## Out of scope

- Changing who segments (shapes D, E, F).
- Chunk-budget changes.
- The emotion, instruct, script-review and stage-1 passes.
- A roster-legality filter on `who` (today's `reconcileSentenceCharacterIds` path is unchanged).
- Any change to stored sentences, the analysis cache version, or `openapi.yaml`.
- The aligner's own known residuals (`aligner.ts:377-385`, `:417-429`).

## Self-check: what this plan has not verified

Assumptions not confirmed in code or by measurement:

1. **Token shares.** Finding 2's 36 to 53% and every per-entry figure are bounds and hand counts. No tokenizer was run, and whether the skill was prompt-cached in the measured call is unknown.
2. **Entry count of the measured call** (about 330) is inferred.
3. **A model can copy four words more reliably than a whole sentence.** Plausible, unmeasured. If local models mangle anchors often, the fallback rate eats the saving. Shadow mode measures it.
4. **Body line structure.** V6 treats a line break as a paragraph boundary, matching the structure parser's fixtures and `sourceSpeechHalfCount`. A source whose paragraphs are hard-wrapped across lines would fail V6 on every call and always fall back. Safe, but no saving. Not checked against the PDF and MOBI parsers.
5. **What the 0.65 to 1.0 coverage of healthy chapters consists of.** If the model was dropping headings, epigraphs or import residue, compact will speak them.
6. **Bracketed `[tags]` in the source.** The skill tells the model to strip them from `text`. Rebuilt text keeps them. `stripAudioTags` removes only a closed vocabulary at synthesis (`server/src/tts/text-normalize.ts:160-165`); other bracketed text would now be spoken where the model used to delete it.
7. **The Settings page renders registry groups without a per-knob change.** Not opened.
8. **Single-word keys cost one token each** on the local and Gemini tokenizers.
9. **Structured decoding accepts the compact schema** on Ollama, llama.cpp and Gemini `schema` mode. It uses only strings, numbers, an enum and optional fields, like the existing emotion schema, but it was not sent to a server.
10. **Model ids on the single-call path.** Today they are "untouched" (`stage2-chunk.ts:489`); compact assigns 1..N. No consumer between the seam and the routes' `chapterId` stamp was found that needs model-chosen ids, but the search was by reading, not by test.
11. **V8's 0.6 and the four-word anchor** are starting values with no calibration behind them.
12. **`buildNormalizedMap` drops combining marks and folds `ё`.** An anchor that differs from the source only in those ways will bind. That is intended, and matches alignment today, but it means an anchor is not a byte-exact proof.

Places where two outcomes are defensible (each is an owner decision below, or is settled here with the reason):

- B-trim or D (decision 1).
- Speak the words the model used to drop, or reproduce the drops (decision 2).
- Confidence only when low, always, or never (decision 3).
- Forked prompt: skip compact, ignore the fork, or compose (decision 4).
- When and for which engines the default changes (decision 5).
- V6 as a hard reject or a soft split at the line break. Settled as hard reject: a soft split invents an attribution for the orphaned line, which is the silent error this plan exists to avoid.
- One compact retry before falling back, or none. Settled as none: the retry costs a model call to save a model call.
- An optional interface method or a `StageCall` flag. Settled as a method: the return type differs, and a flag would make `runStage2Chapter`'s return type depend on its input.

## Owner decisions owed

1. **Which shape?** (a) B-trim, anchors, model keeps segmenting. (b) D, server pre-split with ids, after a separate measurement of parser spans against real chapters. (c) Leave stage 2 as it is. *Recommended: (a).*
2. **Text the model drops today.** (a) Accept that compact speaks every word of the chapter body, after shadow shows what that adds. (b) Require compact to reproduce today's omissions (not possible without the full text; effectively chooses "leave it"). (c) Accept, and add a deterministic strip for whatever shadow shows should not be spoken. *Recommended: (a), moving to (c) only if shadow finds a real class of unwanted text.*
3. **Confidence in the compact reply.** (a) Only when below 0.75; absent means 0.9. (b) On every entry, as today (about 6 more tokens per sentence). (c) Never; rely on the structure engine's derived value and a fixed 0.9 elsewhere. *Recommended: (a).*
4. **A forked attribution prompt.** (a) Compact is skipped while `prompt.sentenceAttribution` is forked, with a log line. (b) Compact runs with the shipped compact skill and ignores the fork. (c) Split the skill into a shared rules file and two output-format files so one fork serves both. *Recommended: (a) now; (c) only if someone asks.*
5. **Changing the default.** (a) Stay `full` until both on-box rows pass, then change to `compact` for every engine in a separate PR. (b) Change for the local engine only, leaving Gemini on `full` (needs a second knob). (c) Never change the default; leave it as an opt-in. *Recommended: (a).*

## Ship notes

(Filled in when status flips to `stable`.)
