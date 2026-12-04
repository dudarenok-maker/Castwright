---
status: active
shipped: null
owner: null
---

# Compact stage-2 output: anchored segments, text rebuilt from the source (#2366)

> Status: active. The owner chose the shape and the rollout on 2026-12-04 (see "Decisions"). The adversarial review ran on 2026-12-04 and is folded in; it added an offline measurement (task 2) that gates the rest. PR A (the rebuild function and the offline replay) is built and not wired into analysis; tasks 3 to 8 wait for the replay gate.
> Key files: `server/src/routes/analysis.ts` (`attributeChapterStage2`), `server/src/analyzer/stage2-chunk.ts`, `server/src/analyzer/stage2-coverage.ts`, `server/src/analyzer/dialogue-structure/aligner.ts`, `server/src/handoff/schemas.ts`, `server/src/handoff/protocol.ts`, `server/src/handoff/emotion-from-tags.ts`, `server/src/parsers/audio-tags.ts`, `server/src/analyzer/runner/transport-analyzer.ts`, `skills/audiobook-sentence-attribution.md`
> URL surface: none (analysis pipeline; one new row on the Advanced settings page, group "Analyzer chunking & truncation guards")
> OpenAPI ops: none. `Sentence` in `openapi.yaml` is unchanged.
> Issue: [#2366](https://github.com/dudarenok-maker/Castwright/issues/2366)

## Summary

Stage 2 asks the model for one JSON entry per sentence **including the sentence's full text**, so annotating a book means regenerating it. On the one measured call (issue #2366, local `qwen36-cw-iq4-32k`, *Ночной дозор*) the model wrote 13,720 output tokens against 7,910 input, and generation was 99.1% of the call.

This plan adds a second, opt-in output shape. The model still decides where each sentence starts and who speaks it, but returns only the speaker and the **first few words** of each sentence (an anchor). The server finds each anchor in the chapter body it already holds and cuts the sentence text out of that body. Nothing downstream changes, because the server hands on the same `SentenceOutput[]` it does today. When an answer cannot be located exactly, in order, that one call is repeated in today's full-text shape.

The model never returns a sentence number in the new shape, so there is no index that can drift.

The chapter body is not the raw manuscript: every parser has already written delivery tags such as `[excited]` into it (finding 5). The rebuild skips those tags when matching and removes them from the sentence text, mapping them to `emotion` with the function the analysis cache already uses, so a stored sentence looks the way it does today.

Before any model-facing code is built, an offline replay (task 2) runs the rebuild rules over full-text replies already on disk and reports how often they reject. A reject rate above 10% stops the build.

The default stays `full`. A later, separate PR changes it to `compact` for every engine once both on-box rows pass. That PR is not part of this plan's task list.

## Benefit / Rationale

- **User:** a local analysis of a long book finishes in roughly half the time or less (estimate below). Every spoken word is the parsed manuscript's own text; the model can no longer paraphrase, drop a dash, or swap `ё` for `е` in what gets read aloud.
- **Technical:** output tokens per stage-2 call fall by an estimated 55 to 65% (range and method in "Token estimates"). On Gemini the same cut is billed output tokens, and the reply recites at most four words per sentence instead of the whole chapter.
- **Architectural:** the text a book is rendered from stops depending on a model copying it correctly. The coverage question changes from "did roughly the right number of words come back" to "did every anchor land, in order, with no line skipped".

## Decisions (owner, 2026-12-04)

Recorded on [#2366](https://github.com/dudarenok-maker/Castwright/issues/2366), comment "Owner choices on the draft plan 298 (2026-12-04)".

1. **Shape: speaker plus anchor.** The model keeps segmenting; the server cuts the text from the body (shape B-trim below). A server pre-split (shape D) is not built here.
2. **Text the model drops today: compact speaks every word of the chapter body.** Accepted after the shadow run shows what it adds. No strip is built in this plan; a deterministic strip is added later only if the shadow records show a real class of text that should not be spoken. What the rules actually restore is narrower than the draft said, see "What decision 2 means in practice".
3. **A forked attribution prompt: compact is skipped.** While `prompt.sentenceAttribution` is forked, the run uses the full-text shape and logs one line for the run.
4. **Default: stays `full` until both on-box rows pass.** Then a separate PR changes it to `compact` for every engine. There is no per-engine knob. The review added conditions on that PR, see "Limits".
5. **Confidence in the compact reply: only when below 0.75.** An absent `confidence` means 0.9. (The draft's recommendation; the owner did not object.)
6. **Parser tags: rebuilt text drops them and the server maps them to `emotion`.** Confirmed by the owner on 2026-12-04 after the review. The rebuild reuses `server/src/handoff/emotion-from-tags.ts`: `[shouting]`→`angry`, `[whispers]`→`whisper`, `[excited]`→`excited`; the other tags are removed and set nothing. A stored sentence stays as it is today. The alternative (the model copies tags into its anchors and stored text keeps them) is not built.

Settled in this plan without an owner choice, each with its reason:

- **A reply that puts one segment across two lines is rejected, not split.** A split would invent an attribution for the orphaned line, which is the silent error this plan exists to avoid.
- **The seam makes no compact retry of its own before the fallback.** The stage runner already retries once on a reply that fails schema validation (`server/src/analyzer/runner/stage-runner.ts:105-115`); that retry stays and is counted in the cost model. A reply that parses but fails a rebuild rule is not retried.
- **A new optional `Analyzer` method, not a flag on `StageCall`.** The return type differs, and a flag would make `runStage2Chapter`'s return type depend on its input.
- **The compact call gets its own handoff key.** `writeInbox` deletes the previous outbox file under the same key (`server/src/handoff/protocol.ts:108-112`), so a fallback or shadow full-text call under the compact call's key would delete the compact reply that explains the fallback.
- **The compact skill is read from disk and is not a forkable prompt knob**, like `non_story_classification` (`server/src/analyzer/runner/prompt.ts:37-39`). The plan then adds exactly one settings row, and the fork rule has one prompt to look at.

### Still open

Nothing is open for the owner. Three values are set by measurement, not by choice: the segment-count floor (V8, starting at 0.6), the anchor length (starting at four words), and the go/no-go reading of the offline replay (the 5% and 10% bars below are starting values, not calibrated; the number itself comes from the operator's books).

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

The coverage floor is 0.6 because "healthy chapters measured 0.65–1.0 against their prose" (`server/src/analyzer/stage2-coverage.ts:40-46`). Words the model leaves out of `text` are never synthesised. Rebuilding text from the source brings them back. Decision 2 accepts this for accepted replies; "What decision 2 means in practice" says which words actually come back.

### 5. The chapter body already carries delivery tags the model is told to remove

The body the server holds is not the raw manuscript. Every parser passes it through `tagHesitantDialog(tagExcitedDialog(tagShoutingDialog(...)))` (`server/src/parsers/text.ts:297-298`, `:364-365`; `epub.ts:173-174`, `:319-320`; `mobi.ts:177-178`). These write a tag **inside** the quote: a quote containing `!` becomes `"[excited] …!"`, likewise `[shouting]` and `[hesitant]` (`server/src/parsers/audio-tags.ts:68-86`), and emphasis becomes `[emphatic] word` (`:133-158`). The skill tells the model to drop these from `text` and reflect them as `emotion` (`skills/audiobook-sentence-attribution.md:120-123`). The coverage guard's `words()` ignores tags (`server/src/analyzer/stage2-coverage.ts:106-118`), but the aligner's normaliser does not. An exact anchor match against the body would therefore miss on most English dialogue, and a raw slice of the body would put tags into sentence text that today's model removes. The design handles both ("Rebuilding the sentences"); the analysis cache already strips these tags and seeds `emotion` from them at persist (`server/src/store/analysis-cache.ts:50-60`), and the rebuild uses that same function.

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

**The design consequence.** If the server rebuilds `text` at the seam, J2 and J6 to J13 are untouched: they receive the same type, with text cut from the body and its parser tags removed as today (finding 5). Only J1 and J3 to J5 need an answer, plus S1 to S3.

## Candidate shapes

Token figures are estimates against the measured call, built from finding 2 and hand counts of the JSON. Shadow mode (task 7) replaces them with measurements.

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
| B-plain / B-trim | unchanged (model) | exact source text | anchors must be found in order; no segment may run across a line; end-of-section attestation | collapse check unchanged; markers-lost depends on the boundary rule keeping each leading dash with its line | none: no index exists | an anchor binds to an earlier copy of the same words inside the previous sentence, moving one boundary by a few words; a lumped quote+tag inside one line |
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
- `start`: the segment's first four words copied from the source, or the whole segment when it is shorter. An anchor never runs past the end of its own segment; the skill says so in those words. The model does not copy a `[tag]` into an anchor.
- `who`: a roster id or `narrator`.
- `confidence`: optional. The model writes it only when below 0.75; the server fills 0.9 when it is absent (decision 5). The 0.75 "Low confidence" line is unchanged, and the structure engine already replaces model confidence with a derived one on aligned sentences (`server/src/analyzer/dialogue-structure/cross-examine.ts:8`).
- `emotion`: optional, as today.
- `end`: the last four words of the section. The model's statement that it reached the end.
- No `id`, no `chapterId`, no `text`. The server numbers segments 1..N in array order and stamps the `chapterId` it is given.

A new zod schema `stage2CompactSchema` (strict) sits beside `stage2Schema` (`server/src/handoff/schemas.ts:164-174`). `who`, `start` and `end` are plain `z.string()` with no `.min()`: the Gemini schema adapter keeps only the keywords in `GEMINI_KEYWORDS`, which has no `minLength` (`server/src/analyzer/runner/schema-adapters.ts:69-73`), so a length rule in the schema would hold on one engine and not another. Rule V1 enforces non-empty on every engine.

The schema must also work with no grammar at all: Gemini defaults to JSON mode without a schema (`server/src/config/registry.ts:91-98`). In that mode the only thing telling the model the shape is the prompt, so both prompt builders need a compact variant: today each ends with "All `chapterId` values in the output MUST be N" (`analysis.ts:3453`, `:3543`), which under a strict schema with no `chapterId` invites a validation failure on every call.

### Rebuilding the sentences

A new pure module, `server/src/analyzer/stage2-compact.ts`:

```
rehydrateCompactStage2(body, chapterId, compact) ->
    { ok: true,  sentences: SentenceOutput[] }
  | { ok: false, reason: CompactRejectReason, detail: string }
```

`chapterId` is a parameter because `sentenceSchema` requires it (`schemas.ts:127`).

**Matching.** The body is normalised with the aligner's offset-preserving normaliser (`buildNormalizedMap`, `aligner.ts:82-163`: quote and dash glyphs, case, `ё`/`е`, whitespace). That normaliser keeps `[tags]`, so before it runs, every closed-vocabulary tag run (`[emphatic]`, `[shouting]`, `[whispers]`, `[laughs]`, `[sighs]`, `[excited]`, `[hesitant]`, `server/src/parsers/audio-tags.ts:6-14`, with the whitespace after it) is cut out of the text to be matched and the offset map is composed so a hit still maps to raw body offsets. Other bracketed text is left alone. An anchor `"Run, you fools` therefore matches the body's `"[excited] Run, you fools`.

**Rules**, walking the segments in order with a cursor:

| Rule | Check | Reject reason |
|---|---|---|
| V1 | the normalised anchor is non-empty, and so is the segment's speaker (`who`, after trimming). A blank speaker is reported under this same reason | `empty-anchor` |
| V2 | the anchor is found at or after the cursor. Exact match only, no prefix or fuzzy fallback. The cursor then moves to the **end** of the matched anchor | `anchor-not-found` |
| V3 | the match does not start in the middle of a word (same test as `isMidWordHit`, `aligner.ts:268-270`) | `anchor-mid-word` |
| V4 | the anchor text does not occur a second time inside its own segment (between its match and the next anchor's match); a repeat that starts in the middle of a word does not count | `anchor-ambiguous` |
| V5 | no word precedes the first segment's boundary | `leading-gap` |
| V6 | no segment carries words on two different lines. A line is the paragraph unit the structure parser and `sourceSpeechHalfCount` already use (`stage2-coverage.ts:248-250`) | `segment-spans-lines` |
| V7 | the word tokens of `end` equal the body's last word tokens, compared with the coverage guard's `words()` the way `endingPresent` is (`stage2-coverage.ts:326-327`). The last segment runs to the end of the body, so its words are a suffix of the body's and need no separate check; a correct reply whose last sentence is shorter than `end` is accepted | `end-missing` |
| V8 | segment count is at least 0.6 of `countSentencesHeuristic(body)` (`sentence-progress.ts:10-14`). The 0.6 is a starting value, calibrated from the shadow records before the default changes | `too-few-segments` |

"Word" everywhere above means a `words()` token (`stage2-coverage.ts:116`, exported for this), so tags and punctuation never count.

**Boundary rule.** Models drop the leading dash or opening quote from a sentence about as often as they keep it; the aligner documents this (`aligner.ts:175-208`). An anchor without its marker matches after the marker, and a boundary left there would hand the dash or quote to the previous segment. So each segment's boundary is its anchor's match position moved left:

1. over any closed-vocabulary tag run and the whitespace around it;
2. over contiguous opening marks directly before that: brackets and opening-only quotes always; a dash, or a glyph that closes a quote in some language, only when it is not attached to the text before it, so `"Go,"she` keeps its closing quote (`isOpeningMark`, `server/src/analyzer/stage2-compact.ts`; agreed by the operator on #5131). A dash or `«` that a space (not a line break) separates from the anchor, as in Russian `— ` and French `« `, is crossed too, so `Il dit : « Viens vite. »` with anchor `Viens vite.` keeps the `«` with the quote. A spaced dash is crossed only when punctuation or a line start precedes it, as in Russian `она. — Пора`; one that follows a letter (`She wondered if — No.`) is an interruption that ends the sentence before it, so it stays there. A closing `»` stays with the words before it, and the rule never crosses a word;
3. repeating 1 and 2 until neither applies;
4. to the start of the line, when only non-word characters lie between the boundary and the previous newline;
5. never left of the previous anchor's end.

A tag and an opening quote therefore belong to the segment they precede. Text before the first boundary that holds no word (a scene rule, a stray dash) is given to the first segment, not dropped; V5 rejects only when a word is there.

**Segment text.** A segment's raw text is the body slice from its boundary to the next boundary; the last runs to the end of the body. Per the operator's ruling A on #5131, the stored `emotion` comes from `extractInlineEmotion(slice, modelEmotion)` (`server/src/handoff/emotion-from-tags.ts`), and the stored text comes from `extractInlineEmotion` run on the slice after each closed-vocabulary tag and the whitespace after it has been cut out, so `"[excited] Run` reads `"Run`, not `" Run`. Every closed-vocabulary tag is removed and whitespace collapsed; when the model gave no `emotion`, the first mapping tag sets it, by the existing table (`:24-32`): `[shouting]`→`angry`, `[whispers]`→`whisper`, `[excited]`→`excited`; `[emphatic]`, `[laughs]`, `[sighs]` and `[hesitant]` are removed and set nothing. This is the mapping the skill gives the model (`skills/audiobook-sentence-attribution.md:120-123`), and the same function the analysis cache already runs on every persisted sentence (`server/src/store/analysis-cache.ts:50-60`). Three differences from today remain and are accepted: the whitespace after a tag is cut with it in the text; the model's reflection of a tag into `emotion` is optional today and certain here; and a tag sitting in a narrator segment sets that segment's emotion, as it would at persist today if the model had left the tag in.

Segments tile the body by construction, so every word of the body appears in exactly one sentence.

Every rule fails in the same direction: the reply is discarded and the call is repeated in the full-text shape. No rule "repairs" a reply; the boundary rule moves a boundary only over characters that are not words.

### What decision 2 means in practice

Compact does not restore everything a full-text reply would have dropped.

- **A whole line the model skips** leaves the previous segment holding words on two lines. V6 rejects it (V5 at the start of a section, V7 at the end), the call falls back, and the full-text result drops that line exactly as today.
- **Words dropped inside a line** (the model's anchors skip part of a line) are restored, because the slice runs to the next anchor. They are spoken in the voice of the segment before them.

So "compact speaks every word" is true of accepted replies, and the new text is in-line only. To show the owner the class of text decision 2 is waiting on, the shadow record also rebuilds a rejected reply with V5 to V7 switched off and reports the words that rebuild would add, split by whether they sit inside or outside a speech span. That lenient rebuild is used for the record only, never for a result.

### What happens to the guard

| Today's evidence | Under compact |
|---|---|
| Coverage ratio below 0.6 (dropped prose) | Cannot occur on an accepted reply: segments tile the body. A reply that stops early is caught by V7 (no valid `end`) or V6 (the last anchored segment would swallow the following lines) |
| Coverage ratio above 1.6, duplicated block (a loop) | A re-emitted sentence lies behind the cursor, so V2 fails. If the same words also occur later, the segment before it spans lines and V6 fails |
| Ending present | V7 |
| Markers lost (#2342) | Depends on the boundary rule. The check counts sentences whose text opens with the dialogue marker (`classifyDialogueLine`, `stage2-coverage.ts:182-193`, used at `:415-422`); the narrator default (`narrator-default.ts:50-63`) and the aligner's speech spans (`aligner.ts:596-603`) read the same leading marker. Without the boundary rule a dash-less anchor would lose the marker on every such line. With it the marker is the body's own, and the check stays live as a backstop |
| Dialogue collapse (#2325) | Unchanged and still live. `validateStage2Coverage` still runs on the rebuilt sentences inside `runStage2WithCoverageGuard` (`stage2-coverage.ts:696`), and this check reads `characterId`. It judges only a span with at least 20 speech lines (`STAGE2_MIN_SPEECH_HALVES`, `stage2-coverage.ts:175`) |
| Deterministic-failure stop and re-split (`stage2-coverage.ts:728-732`, `stage2-chunk.ts:447-454`) | Unchanged; it now only ever sees a collapse verdict or a full-text fallback's verdict |

The remaining gap, stated plainly: inside **one line**, a model that skips a boundary merges two sentences under one speaker (a quote and its tag read in one voice). V6 cannot see inside a line. V8 catches it in bulk, and the structure engine's existing `lumped` detection (`aligner.ts:600-603`) catches it per sentence for the seven supported languages. The equivalent today is the model lumping the same quote and tag into one `text`; compact does not create this failure.

### Per-call flow and fallback

Inside `callForBody` (`analysis.ts:3745-3775`), when the knob says `compact`:

1. Build the compact variant of the prompt. Call the analyzer's new optional method `runStage2ChapterCompact` (same arguments as `runStage2Chapter`).
2. `rehydrateCompactStage2(subBody, chapterId, reply)`.
3. On `ok`, return `{ sentences }`. The chunker, guard, structure engine and persistence proceed unchanged.
4. On a reject, or on `AnalyzerInvalidOutputError` from the compact call, log one line (`[analysis:stage2-compact] ch=<n> seq=<k> fallback reason=<reason>`), count it, and call today's `runStage2Chapter` with today's prompt for the same span. Its result is returned as if compact had never been tried.
5. Every other error propagates untouched: truncation still drives the chunker's re-split (`stage2-chunk.ts:430-436`), and unreachable, abort, blocked and reasoning-overflow keep their existing handling.

**Cost of a bad call.** A compact reply that fails schema validation is retried once by the stage runner, in compact, before `AnalyzerInvalidOutputError` is thrown. The worst case for one span is therefore two compact generations plus the full-text call (itself up to two generations). A reply that parses but fails a rebuild rule costs one compact generation plus the full-text call. The shadow record and the on-box rows count runner retries separately from rule rejects.

The method is optional on the `Analyzer` interface, like `runNonStoryClassification` (`server/src/analyzer/types.ts:152`), so a test double may omit it and the seam then runs full-text. Every production analyzer extends `TransportAnalyzer` (`gemini.ts:38`, `ollama.ts:42`, `openai.ts:41`) and so has it. `FallbackAnalyzer` and the lazy proxy forward it unconditionally with `!`, exactly as they forward `runNonStoryClassification` (`server/src/analyzer/index.ts:468-470`, `:316`). `OpenAIAnalyzer` wraps each stage method in `withEndpointId` (`server/src/analyzer/openai.ts:100-102`); the compact method gets the same wrapper.

**Handoff key.** The compact call is keyed `c2-ch{n}` and `c2-ch{n}-c{seq}`, from a new `stage2CompactHandoffKey` beside `stage2HandoffKey` (`server/src/handoff/protocol.ts:61-63`), with the two forms added to the `HandoffKey` union (`:35-45`). The files are `<manuscript>-stagec2-ch{n}.json` (`:76-80`). The name is chosen so that the existing readers of full-text stage-2 files do not pick it up: `scripts/diff-analysis-ab.mjs:205` matches `stage2.*-ch\d+\.json` and validates against the full-text schema. The full-text call keeps `2-ch{n}` exactly.

Chunk budgets stay sized for the full-text shape in this plan. A fallback re-runs the same span in full text, so the span must still fit that shape.

### The prompt

A second skill file, `skills/audiobook-sentence-attribution-compact.md`, with skill name `per_chapter_stage2_compact` in `SKILL_FILES` and no entry in `SKILL_TO_PROMPT_ID`, so `loadSkill` reads it straight from disk (`server/src/analyzer/runner/prompt.ts:62-68`). It is not in the registry and cannot be forked. It is the current skill with "What to produce" (`skills/audiobook-sentence-attribution.md:12-77`), the `text`/`id`/`chapterId` lines of "Rules" (`:78-92`), the confidence instruction and the tag rule (`:120-123`, now "do not copy a `[tag]` into `start`") rewritten for the compact shape. "Attribution heuristics" (`:125-133`) and "Splitting dialogue from narrative tags" (`:134-177`) stay word for word, and "Emotion delivery" stays word for word except the tag rule; a drift-guard test pins this (the pattern used at `server/src/routes/analysis.test.ts:8638`).

Both prompt builders (`buildStage2ChapterInbox`, `buildStage2ChunkInbox`) take a shape argument. For `compact` the closing "All `chapterId` values…" sentence (`analysis.ts:3453`, `:3543`) is replaced by one that names the compact shape. For `full` the output is byte-identical to today.

**Forked prompt (decision 3).** The check is lazy: it runs on the first call that would go compact, never when the knob is `full`. If `readPrompt('prompt.sentenceAttribution').isForked` (`server/src/config/prompts.ts:70-83`), compact is skipped for the rest of the run and one line is logged for the run (`[analysis:stage2-compact] skipped: prompt.sentenceAttribution is forked`). "The run" is the analysis job: the job creates one latch object and passes it to every chapter's `attributeChapterStage2`, the way the escalation budget object is shared (`analysis.ts:3913`). A caller that passes none (the eval harness) gets one per call.

### The knob

`analyzer.stage2.outputShape`, enum `full | shadow | compact`, default `full`, env `STAGE2_OUTPUT_SHAPE`, group `analyzer-chunking` (the block at `server/src/config/registry.ts:121-221`), `apply: 'live'`, `risk: 'medium'`. Owed in the same commit as the registry entry:

- the read at the seam through `configValue`, once per call. `server/src/config/registry-knob-read.guard.test.ts` fails the build on a knob with no resolver-backed read;
- `npm run config:sync` so `server/.env.example` carries it (`npm run config:check` fails otherwise);
- its row in `docs/wiki/Advanced-Settings.md` (first cell equal to the registry label) and the intro count going from 115 to 116 (`:14`). `scripts/tests/knob-docs-sync.test.mjs:135-173`, run by `npm run test:hooks`, fails otherwise;
- no frontend change: the Advanced settings page renders any registry enum from its descriptor (`src/components/settings/override-row.tsx:431`).

### Shadow mode

`shadow` runs both shapes for every call. The full-text result is the one used. The compact reply is rebuilt and compared, and one JSON record per call is written next to the handoff forensics:

- validation verdict and reject reason; whether the stage runner retried the compact call;
- **boundary agreement**: share of the full-text sentences' start offsets (from `locateSentenceRanges`, `aligner.ts:658-675`) that are also compact boundaries;
- **speaker agreement**: share of body characters carrying the same `characterId` in both;
- **words newly spoken**: body words present in the compact result and absent from the full-text one, with their text. For a rejected reply, the same from the lenient rebuild, split inside/outside a speech span ("What decision 2 means in practice");
- output tokens for each call, and generation time for the local engine.

**Where the token and time figures come from.** The stage runner's `send` returns only text (`server/src/analyzer/runner/stage-runner.ts:297`), although the transport result it holds carries `usage.outputTokens` on every transport (`server/src/analyzer/runner/transport.ts:94-98`). Task 7 adds an optional `onUsage` callback to `StageCall`, fired by `send` once per transport call. The shadow branch gives each of its two calls its own copy of the `StageCall`, with its own `onUsage` and, for the local engine, its own `onEvalTiming` that also forwards to the pass accumulator `withPassEval` installed (`server/src/analyzer/analyzer-eval-stats.ts:186-193`). `onEvalTiming` fires only on the Ollama transport and only with `analyzer.evalStats.enabled` on (`server/src/analyzer/types.ts:33-36`, `server/src/analyzer/transports/ollama-transport.ts:614`), so generation seconds exist for Ollama only. The review suggested reading Gemini's token count from an existing log line; the only such line is printed on truncation (`server/src/analyzer/transports/gemini-transport.ts:498-502`), so it cannot serve.

So each on-box pass bar reads: output tokens from the record's `onUsage` figure (every engine); generation seconds from the record's `evalDuration` (Ollama); wall clock per call from the record's own start and end timestamps (every engine, used for the time bar on llama.cpp endpoints and Gemini).

Shadow doubles the cost of a run. It is a measurement mode, never a default.

**Comparability.** Two full-text runs of the same chapter also disagree with each other, so the on-box protocol measures that control first and judges compact against it. Both figures must be computed the same way: on the **raw replies**, with task 7's comparison function, from copies of the outbox files taken after each run. Comparing stored sentences would mix in the structure engine's corrections. The run sheet must make each run actually call stage 2 (a cached chapter makes no call; the sheet names the action and confirms a fresh inbox file), and must clear or timestamp the handoff directory before the fork check, because a `stagec2-ch*` file from an earlier run survives a run that makes no compact call.

### Rollout

1. PR A ships tasks 1 and 2: the pure rebuild module and the replay script. No product path reaches them.
2. The operator runs the replay on real books (the gate below). On no-go, the rules go back for redesign and nothing else is built.
3. On go, PR B ships tasks 3 to 8 with the default `full`. Behaviour for every existing install is byte-identical.
4. The two on-box rows are run in `shadow`, then in `compact`. V8 and the anchor length are calibrated from the shadow records. The owner reads the "words newly spoken" records and says whether any class of text needs a strip (decision 2).
5. When both rows pass and the conditions in "Limits" are met, a separate PR changes the default to `compact` for every engine (decision 4).

Undo at any point: set the knob back to `full`. Nothing stored changes shape, so no migration exists in either direction.

### Limits

Known weak cases, none of which produce a wrong voice silently, all of which reduce the saving or the guard's strength:

- **A merged-paragraph source.** *Ночной дозор* has a paragraph of about 110,000 characters (register row B1). Inside one line V6 sees nothing, so a truncated or lumped reply there is caught only by V7 and V8.
- **CJK.** "Four words" means nothing in text without spaces, so the skill must give a character count for zh and ja (starting value: the first eight characters). `countSentencesHeuristic` splits only on `.`, `!`, `?` followed by whitespace (`sentence-progress.ts:13`): it ignores `。`, `！`, `？`, `…`, `»` and `”`, so V8 is vacuous for CJK and weak for Russian and French.
- **The parser's tag detectors are quote-based**, so the tag handling matters most for English. It is exercised for Russian only through emphasis.
- **Alignment of tagged bodies.** The aligner's own normaliser keeps tags while sentence text has none. That is today's behaviour for full-text replies and is unchanged here.
- **Other readers of full-text stage-2 files.** The attribution-eval harness calls `attributeChapterStage2` directly (`server/src/analyzer/attribution-eval/run-eval.ts:217`) and so follows the knob; a comparison run must pin it to `full`. `scripts/diff-analysis-ab.mjs` reads outbox files by name and does not see compact files.

**Conditions on the default-change PR**, because it covers every engine: besides the two rows passing, the Group B row's CJK leg and its OpenAI-compatible endpoint leg must have been run. If either fails, the default changes only where it passed, which needs the owner to revisit decision 4.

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

- **New seams:** `analyzer/stage2-compact.ts` (pure); the replay script; the optional `Analyzer.runStage2ChapterCompact`; `stage2CompactSchema`; the `c2-ch{n}` handoff key; the optional `StageCall.onUsage`; the `analyzer.stage2.outputShape` knob; the disk-only compact skill.
- **Invariants preserved:** OpenAPI stays the type source of truth and `Sentence` does not change. `SentenceOutput` with required `text` remains the only shape past the seam. No new `server/src/gpu/` import edge. No write to `cast.json` or `state.json` is added or moved.
- **Migration:** none. The analysis cache, `manuscript-edits.json` and every stored sentence keep today's shape. A cached chapter is reused whichever shape produced it.
- **Reversibility:** the knob. With `full`, the new code is not reached.

## Invariants to preserve

1. Everything after the seam receives `SentenceOutput[]` with non-empty `text` (`server/src/handoff/schemas.ts:124-162`).
2. With the knob at `full`, stage-2 prompts, requests and handoff filenames are byte-identical to before this plan (`analysis.ts:3745-3775`, `stage2-chunk.ts:521-532`, `protocol.ts:61-63`), and the fork check does not run.
3. A compact reply is never partly used. It is accepted whole or discarded whole.
4. Rebuilt segments tile the body: the `words()` tokens of the sentences, in order, equal the `words()` tokens of the body.
5. Rebuilt sentence text carries no closed-vocabulary `[tag]`, and equals what `extractInlineEmotion` returns for its body slice with the tags so cut (each tag and the whitespace after it; see "Segment text").
6. A leading dialogue marker or opening quote is in the same sentence as the words it introduces.
7. `validateStage2Coverage` still runs on every accepted result, compact or not (`stage2-coverage.ts:696`, `stage2-chunk.ts:476-481`).
8. The model's reply carries no sentence index in the compact shape, and no code path trusts one.
9. Truncation (`AnalyzerTruncatedError`) still reaches the chunker's re-split and never triggers a full-text fallback.
10. The compact and full skills share their attribution and splitting sections word for word.

## Task breakdown

Eight tasks, in order. **Each task is one commit**: one coherent change, its tests, and its mutation check (the implementer applies each listed mutation, sees the named test go red, and reverts it; the commit message says so).

- **PR A: tasks 1 and 2.** No model or GPU.
- **The gate:** an operator step on the box, between the PRs (see task 2).
- **PR B: tasks 3 to 8, conditional on the gate reading "go".** No model or GPU for the tasks themselves: every analyzer is a test double. Task 8 adds the two on-box register rows, which are the only work here that needs a real model.

Test commands. Every new test file below runs in the main server battery: `npm --prefix server run test -- <path relative to server/>`. `server/src/analyzer/gemini.test.ts` is in `SLOW_FILES` (`server/vitest.config.slow.ts:45-57`), is excluded from that battery, and runs only with `npm --prefix server run test:slow -- src/analyzer/gemini.test.ts`. No task edits it; task 4 adds a method to `TransportAnalyzer`, which `GeminiAnalyzer` extends (its base class does not change), so task 4 runs it as a regression check. No new test file in this plan belongs in `SLOW_FILES`.

Fixtures. A chapter body in any test here comes from the real parser (`parseText`, `server/src/parsers/text.ts:281`), never from the markdown file read raw, so it carries the tags a real body carries. The shared fixture is Chapter One of `server/src/__fixtures__/the-coalfall-commission.md` (its line 29 holds a quote with `!`, so the parsed body has an `[excited]` tag), with a new committed full-text attribution at `server/src/analyzer/__fixtures__/stage2-compact/coalfall-ch1.full.json` (hand-written to the skill's rules: no tags in `text`) and a helper `toCompact(full, words)` that derives a compact reply from a full-text one.

### Task 1. Compact schema and the rebuild function

**PR A.**

*Benefit (technical):* the whole safety argument lives in one pure, exhaustively testable function before any model is involved.

- **What:** `stage2CompactSchema` and its type; `rehydrateCompactStage2(body, chapterId, compact)` with tag-skipping matching, rules V1 to V8, the boundary rule and tag-stripped text; `toCompact`; export `buildNormalizedMap` and `words` (no behaviour change in either file); the Coalfall fixture.
- **Files:** `server/src/handoff/schemas.ts` (new schema after `:174`, type beside `:204-205`); `server/src/analyzer/stage2-compact.ts` (new, includes `toCompact`); `server/src/analyzer/dialogue-structure/aligner.ts:82` (add `export`); `server/src/analyzer/stage2-coverage.ts:116` (add `export`); `server/src/analyzer/__fixtures__/stage2-compact/coalfall-ch1.full.json` (new); `server/src/analyzer/stage2-compact.test.ts` (new). Reads, does not change: `server/src/handoff/emotion-from-tags.ts`, `server/src/parsers/audio-tags.ts`.
- **Acceptance:**
  - Round trip: `rehydrate(parsedBody, 1, toCompact(full, 4))` returns the fixture's speakers and texts, ids 1..N, `chapterId` 1; invariants 4, 5 and 6 hold.
  - Tags: for a body holding `"[excited] Run, you fools!"`, the anchor `"Run, you fools` matches; the sentence text is `"Run, you fools!"`; its `emotion` is `excited` when the reply gave none and the reply's own value when it gave one. For a body made by `parseText` from `He was *very* sure.`, the anchor `He was very sure` matches across `[emphatic]`, the text has no tag and no `emotion` is set.
  - Boundary rule: on a Russian dash line `— Идём, — сказала она.` an anchor `Идём,` (no dash) yields a sentence starting with the dash; on an English line an anchor `Leave it,` (no opening quote) yields a sentence starting with the quote; a `---` line before the first anchor is kept in the first sentence and does not cause `leading-gap`.
  - An absent `confidence` comes back as 0.9; a present one is kept.
  - One case per reject reason, each built by damaging the Coalfall reply: delete the last third of the segments but keep `end` (`segment-spans-lines`); repeat segments 5 to 9 after segment 9 (`anchor-not-found`); drop `end` (`end-missing`); an empty `start` (`empty-anchor`); an anchor that begins mid-word (`anchor-mid-word`); an anchor whose words recur inside its own segment (`anchor-ambiguous`); a first anchor that skips the opening sentence (`leading-gap`). For `too-few-segments`: a synthetic body of ten lines of four sentences each with a reply that keeps only each line's first segment; the test first asserts the ratio is below 0.6, then the reject.
  - V7 passes when `end` differs from the body's tail only in punctuation or a tag, and fails when a word differs.
  - `stage2CompactSchema` rejects an entry carrying `text`, `id` or `chapterId`; its JSON schema has no `minLength`.
  - Mutations that must turn the test red: move the cursor to the anchor's start plus one instead of its end; remove V6; remove the tag-skipping step; remove step 2 of the boundary rule; return the raw slice instead of the `extractInlineEmotion` text.
  - `npm --prefix server run test -- src/analyzer/stage2-compact.test.ts src/analyzer/dialogue-structure src/analyzer/stage2-coverage.test.ts` passes; `npm run typecheck` passes.
- **Not in scope:** any caller in the product; the skill; the knob; any change to how the aligner or the coverage guard behaves.

### Task 2. Offline replay measurement

**PR A.** Its real-book run is the gate.

*Benefit (technical):* shows, at no model cost, whether the rules reject replies that are fine, before any model-facing code is written.

- **What:** a read-only script that takes full-text stage-2 replies already on disk, converts each with `toCompact`, runs `rehydrateCompactStage2` against the body the model was given, and reports the reject rate per rule. The handoff directory keeps, per call, the prompt at `inbox/<manuscript>-stage2-ch{n}[-c{k}].md` and the raw reply at `outbox/<same name>.json` (`server/src/handoff/protocol.ts:14-16`, `:70-80`); it lives under `server/handoff/` of the checkout or install that ran the server and is git-ignored (`.gitignore:120-126`). The body is the tail of the prompt after its last heading: `## Chapter N — title` (`analysis.ts:3480-3482`) or `## Section to attribute (…)` (`:3567-3569`). So the script needs only the handoff directory, not the workspace.
- **Files:** `server/src/analyzer/stage2-compact-replay.ts` (new, pure: pair files, extract the body, replay, tally); `server/scripts/stage2-compact-replay.ts` (new CLI, run as `npx tsx server/scripts/stage2-compact-replay.ts --handoff <dir> [--words 4] [--out <file>]`; it opens files for reading only and writes only `--out`); `server/src/analyzer/stage2-compact-replay.test.ts` (new); `docs/testing/2366-stage2-compact-replay.md` (new: how to run it, the gate, and the fixture's table as a worked example).
- **Output:** a markdown table: per manuscript and in total, the calls replayed, calls skipped (reply not parseable as `stage2Schema`, or no matching prompt), accepted, and rejected per rule (V1 to V8), plus the first 200 characters around each of the first five rejects of each rule. It also reports the same tally with tag-skipping off and with the boundary rule off, so the two repairs' effect is visible.
- **Acceptance:**
  - A unit test writes the Coalfall prompt and full-text reply into a temp handoff directory, runs the replay, and gets 1 call, 0 skipped, 0 rejected.
  - The same test with a damaged reply file reports the right rule, and with a non-JSON reply file reports it as skipped, not rejected.
  - The body extracted from a chapter prompt and from a section prompt equals the body that built them (built with the real builders).
  - Mutations: take the body from the first heading instead of the last; count a skipped file as accepted.
  - `npm --prefix server run test -- src/analyzer/stage2-compact-replay.test.ts` passes; `npm run typecheck` passes.
- **The gate (operator step on the box, not an agent task).** After PR A merges, the operator, or an on-box chain reading the real `server/handoff/` directory read-only, runs the script over the replies left by real analyses: at least one English book and *Ночной дозор*, at least 100 calls in total. The table is committed to `docs/testing/2366-stage2-compact-replay.md`.
  - **Go:** at most 5% of replayed calls rejected in total, and no single rule above 3%.
  - **No-go:** more than 10% rejected. Tasks 3 to 8 are not started; the rules are redesigned from the table and task 1 is revised.
  - **Between 5% and 10%:** each reject class is read. Go only if the rejects are replies that today's guard also failed, or a class one rule change removes; that change lands (in task 1's module, with its test) before task 3.
  - What this measures and does not: it tests whether sentence starts the model copied in full can be located and tile the body. A model writing anchors directly may do better or worse; that is the shadow run's job. The bar is set at 10% because the on-box row requires 90% of calls to validate, and the replay is the easier case.
- **Not in scope:** any model call; reading or writing the workspace; a register row (PR A ships no behaviour that needs proving).

### Task 3. Compact skill and compact prompt variants

**PR B**, built only if the gate reads "go".

*Benefit (technical):* the model is told the shape in words, so compact works where no grammar is enforced (Gemini JSON mode, an OpenAI-compatible endpoint with structured output off).

- **What:** the compact skill file, read from disk and not registered as a prompt; skill name `per_chapter_stage2_compact`; a shape argument on both stage-2 prompt builders.
- **Files:** `skills/audiobook-sentence-attribution-compact.md` (new); `server/src/analyzer/runner/prompt.ts:18-40` (`SKILL_FILES` only; nothing added at `:46-52`); `server/src/routes/analysis.ts` (the two builders, closing sentences at `:3453` and `:3543`); `server/src/analyzer/runner/stage2-compact-skill.test.ts` (new); `server/src/routes/analysis.test.ts` (builder cases).
- **Acceptance:**
  - "Attribution heuristics" and "Splitting dialogue from narrative tags" are byte-identical between the two skill files; "Emotion delivery" is identical except the tag rule.
  - The compact skill's JSON example parses under `stage2CompactSchema`; no line of it asks for `text`, `id` or `chapterId`; it states that an anchor never runs past the end of its own segment, that a `[tag]` is not copied into `start`, and gives the character-count rule for zh and ja.
  - `loadSkill('per_chapter_stage2_compact')` returns the file, and still does when `prompt.sentenceAttribution` is forked.
  - Each builder with shape `full` returns a string byte-identical to today's (snapshot taken before the change); with `compact` it contains no `chapterId` sentence.
  - The registry's knob count is unchanged.
  - Mutations: change one word in the compact skill's "Splitting" section; add `"text"` to the compact example; leave the `chapterId` sentence in the compact chunk builder.
  - `npm --prefix server run test -- src/analyzer/runner/stage2-compact-skill.test.ts src/routes/analysis.test.ts` passes; `npm run test:hooks` passes.
- **Not in scope:** sending the skill to any model; changing a word of the existing skill; the fork-skip rule (task 5).

### Task 4. Analyzer plumbing

**PR B**, built only if the gate reads "go".

*Benefit (architectural):* every engine and the fallback chain reach the new shape through the one runner, with no per-engine code.

- **What:** optional `runStage2ChapterCompact` on `Analyzer`; its implementation in `TransportAnalyzer`; the `withEndpointId` wrapper in `OpenAIAnalyzer`; unconditional forwarders in `FallbackAnalyzer` and the lazy proxy; `stage2CompactHandoffKey` and the two new `HandoffKey` forms; `stage2CompactSchema` in `STAGE_GRAMMAR_SCHEMAS`.
- **Files:** `server/src/analyzer/types.ts` (after `:96-101`); `server/src/analyzer/runner/transport-analyzer.ts` (after `:51-63`); `server/src/analyzer/openai.ts` (after `:100-102`); `server/src/analyzer/index.ts` (`:311-316` and beside `:437-440`); `server/src/handoff/protocol.ts:35-45` and `:61-63`; `server/src/analyzer/capabilities.ts:97-106`; tests: `server/src/analyzer/runner/transport-analyzer.compact.test.ts` (new), `server/src/analyzer/fallback.test.ts`, `server/src/analyzer/openai-analyzer.test.ts`, `server/src/analyzer/runner/schema-adapters.test.ts` (`:30` map and its snapshot), `server/src/analyzer/capabilities.test.ts` (`:40`).
- **Why the schema joins `STAGE_GRAMMAR_SCHEMAS`:** that list is pinned as "exactly the grammar schemas the stage runner sends" (`capabilities.test.ts:40`), so it must stay true; eight becomes nine. It does **not** make the model Test action cover the compact shape: Test probes only the largest schema (`capabilities.ts:381-385`), and the compact schema is smaller than the current largest, so `largestStageSchema` (`:114-126`) is unchanged, which the test asserts. Whether each server's structured decoding accepts the compact schema is proven on the box.
- **Acceptance:**
  - The compact call sends skill `per_chapter_stage2_compact`, `stage2CompactSchema` as both grammar and validation schema, and key `c2-ch{n}` (or `c2-ch{n}-c{seq}` when `stage2CallSeq` is set).
  - The full-text call's key, skill and schema are unchanged (existing tests stay green untouched).
  - With the primary unreachable, a compact call lands on the fallback analyzer's compact method.
  - An `OpenAIAnalyzer` compact call carries its endpoint id.
  - The Gemini adapter's dropped-keyword snapshot for the compact schema is empty.
  - `outboxPath` for the compact key does not match `scripts/diff-analysis-ab.mjs`'s `stage2.*-ch\d+\.json` pattern.
  - Mutations: make the `FallbackAnalyzer` forwarder call `runStage2Chapter`; pass `stage2ChapterSchema` as the compact grammar; build the compact key with `stage2HandoffKey`.
  - `npm --prefix server run test -- src/analyzer src/handoff` passes; `npm --prefix server run test:slow -- src/analyzer/gemini.test.ts` passes; `npm run typecheck` passes.
- **Not in scope:** calling the new method from the route; any per-engine prompt or payload change; the rate limiter.

### Task 5. The knob and the seam

**PR B**, built only if the gate reads "go".

*Benefit (user):* the faster path exists and can be switched on, and a bad reply costs time, never a wrong voice.

- **What:** the registry entry with options `full | compact` (task 7 adds `shadow`), default `full`; its wiki row and the count bump; the compact path with per-call fallback in `callForBody`; the lazy, once-per-run forked-prompt skip; the streamed counter also counts `"who":`.
- **Files:** `server/src/config/registry.ts` (new entry in the `analyzer-chunking` block, after `analyzer.stage2.coverageRetries` at `:212-221`); `server/.env.example` (by `npm run config:sync`); `docs/wiki/Advanced-Settings.md` (a row in section 2, `:130`, and the count at `:14`, 115 to 116); `server/src/routes/analysis.ts` (`:3745-3775` the seam; the `attributeChapterStage2` options at `:3654` for the run latch; the two job call sites at `:7844` and `:10318` to pass it); `server/src/analyzer/sentence-progress.ts:22-25`; tests: `server/src/routes/analysis.stage2-compact.test.ts` (new), `server/src/analyzer/sentence-progress.test.ts` (`:17-27`), `server/src/config/registry.test.ts`.
- **Acceptance** (the route test drives the real `attributeChapterStage2` on the parsed Coalfall Chapter One with a test-double analyzer):
  - Knob `compact`, good compact reply: the result is the fixture's sentences, the full-text method is never called, and no `fallback` line is logged.
  - Knob `compact`, a reply truncated but still carrying `end`: exactly one full-text call for the same span, made with the full-text prompt, its result returned, and one `fallback reason=segment-spans-lines` line.
  - Knob `compact`, `AnalyzerInvalidOutputError` from the compact call: one full-text call, as above.
  - Knob `compact`, `AnalyzerTruncatedError` from the compact call: it reaches the chunker's re-split and no full-text fallback call is made for that span (invariant 9).
  - Knob `compact`, a test double with no compact method: full-text call, no error.
  - Knob `compact`, `prompt.sentenceAttribution` forked, two chapters sharing one latch: the compact method is never called and the skip line is logged exactly once.
  - Knob `full`: the compact method is never called, `readPrompt` is not called by the seam, and the prompt and handoff key equal a snapshot taken before this task's change (invariant 2).
  - A knob change between two calls of one chapter applies to the second call.
  - `countStreamedSentences` counts `"who":` entries and still counts `"characterId":` ones.
  - Mutations: return the rebuilt sentences when `ok` is false; catch `AnalyzerTruncatedError` in the fallback branch; read the knob once per job instead of per call; drop the fork check; run the fork check when the knob is `full`.
  - `npm --prefix server run test -- src/routes/analysis.stage2-compact.test.ts src/analyzer/sentence-progress.test.ts src/config` passes; `npm run config:check` and `npm run test:hooks` pass; `npm run typecheck` passes.
- **Not in scope:** `shadow`; chunk-budget changes; any change to `runStage2ChapterChunked` or the coverage guard; the frontend; changing the default.

### Task 6. Structure-engine and guard regression on rebuilt text

**PR B**, built only if the gate reads "go".

*Benefit (technical):* shows the downstream jobs (J5 to J8) really are unaffected, on a fixture that can prove it.

The existing fixture cannot: its mock is 14 dialogue fragments with no dashes and no narration (`server/src/routes/analysis.structure-fixture.test.ts:86-108`), the coverage guard is switched off for the whole file (`:134-159`), and its chapter has 13 dash lines, below the 20 the collapse check needs (`stage2-coverage.ts:175`). So this task adds its own.

- **What:** tests and fixtures only.
- **Files:** `server/src/analyzer/__fixtures__/stage2-compact/coalfall-ru-dash.full.json` (new: a complete full-text attribution of `server/src/__fixtures__/the-coalfall-commission.ru-dash.md`, every sentence, narration included, dashes kept, with the same deliberate speaker errors the existing mock carries); `server/src/routes/analysis.stage2-compact.structure.test.ts` (new, guard on with the default retries).
- **Acceptance:**
  - Full run: the complete attribution through the full-text path passes the coverage guard and yields a set of corrections, flags and an `alignedPct`.
  - Compact run: the same attribution through `toCompact` and the knob at `compact` yields the same sentences, corrections, flags, `alignedPct`, scene-break flags and narrator-default result, and logs no `fallback` line.
  - The same with every leading dash removed from the anchors (the boundary rule's case) gives the same result.
  - Collapse: on a synthetic body with at least 20 speech lines, a compact reply giving every dash line to `narrator` fails the guard as a dialogue collapse and is retried (invariant 7); the test asserts the verdict was `evaluable`.
  - Mutation: skip `validateStage2Coverage` when the result came from compact.
  - `npm --prefix server run test -- src/routes/analysis.stage2-compact.structure.test.ts` passes.
- **Not in scope:** production code, and the existing `analysis.structure-fixture.test.ts`. If a case fails because of a real defect in tasks 1 to 5, the implementer reports it and does not widen this commit; the fix is dispatched separately per the repo's incidental-findings rule.

### Task 7. Shadow mode

**PR B**, built only if the gate reads "go".

*Benefit (technical):* turns every estimate in this plan into a measurement on the operator's own books before anything changes for them.

- **What:** add `shadow` to the knob's options (and to its wiki row; no count change); the `shadow` branch at the seam; the pure comparison function, including the lenient rebuild for rejected replies; `StageCall.onUsage`; one JSON record per call beside the handoff forensics; one summary line per chapter in the analysis log.
- **Files:** `server/src/config/registry.ts` (the entry from task 5), `server/.env.example` (by `config:sync`), `docs/wiki/Advanced-Settings.md` (the row's options); `server/src/routes/analysis.ts:3745-3775`; `server/src/analyzer/stage2-compact-compare.ts` (new); `server/src/analyzer/stage2-compact.ts` (a lenient mode that skips V5 to V7, used by the comparison only); `server/src/analyzer/types.ts` (`onUsage` beside `onEvalTiming`, `:33-36`); `server/src/analyzer/runner/stage-runner.ts` (fire it in `send`, `:278-297`); `server/src/handoff/protocol.ts` (a path helper for the record, beside `outboxPath` at `:76-80`); tests: `server/src/analyzer/stage2-compact-compare.test.ts` (new), `server/src/routes/analysis.stage2-compact.test.ts`, `server/src/analyzer/runner/stage-runner.request-controls.test.ts` or a sibling for `onUsage`.
- **Acceptance:**
  - On Coalfall, identical attributions give 100% boundary and speaker agreement.
  - Moving one speaker gives the exact expected character share.
  - A full-text fixture with one in-line sentence removed reports that sentence's text under "words newly spoken".
  - A compact reply that skips a whole line is reported as rejected (`segment-spans-lines`), and its record lists that line's words from the lenient rebuild, marked inside or outside a speech span.
  - In `shadow`, the route returns the full-text result even when the compact reply is valid and different.
  - In `shadow`, a compact call that throws anything (including truncation) is recorded and never fails or re-splits the chapter; only the full-text call's errors propagate.
  - The record is written under the compact call's key and holds the verdict, the reject reason, whether the runner retried, the comparison figures, each call's start and end time, each call's `onUsage` output tokens, and `evalDuration` when the transport reported it.
  - With `withPassEval` wrapping the chapter, the pass accumulator still receives both calls' timings.
  - `onUsage` fires once per transport call with the transport's own figure, and is not required (a `StageCall` without it works as today).
  - Mutations: return the compact result in shadow mode; compute speaker agreement per sentence instead of per character; let a shadow compact error propagate; use the lenient rebuild's sentences as a result.
  - `npm --prefix server run test -- src/analyzer/stage2-compact-compare.test.ts src/routes/analysis.stage2-compact.test.ts src/analyzer/runner src/config` passes; `npm run config:check` and `npm run test:hooks` pass.
- **Not in scope:** a UI for the records; aggregating records across a book (the run sheet does that with the comparison function from a throwaway script); calibrating V8 or the anchor length.

### Task 8. Docs and bookkeeping, including the on-box rows

**PR B**, built only if the gate reads "go".

*Benefit (user):* the operator can find the switch, and the owed acceptance is recorded where it will be run.

- **What:** the two on-box register rows and their run sheet; the two release-notes entries. (The wiki row landed with the knob in task 5.)
- **Files:** `docs/testing/onbox-acceptance-register.md` (a Group B row from the marker at `:975`, currently `B111`; a Group E row from the marker at `:1130`, currently `E123`; both markers bumped; the Group B and Group E counts and the owed total at `:57-73`); `docs/testing/2366-stage2-compact-onbox-acceptance.md` (new run sheet); `docs/testing/onbox-acceptance-register-live-view.html` (rows added by hand, figures by `npm run register:build`); `docs/release-notes-next.md`; `RELEASE_NOTES.md`; `docs/features/INDEX.md`.
- **Acceptance:**
  - `npm run check:onbox-register`, `npm run register:build`, `npm run config:check` and `npm run check:plan-numbers` pass.
  - Each row states what to observe, the setup and where the criteria live, with the text under "On-box acceptance" below.
  - The run sheet states, for each pass bar, which record field supplies the number; how each run is made to call stage 2 and how that is confirmed; that outbox files are copied after each run; and that the handoff directory is cleared or timestamped before the forked-prompt check.
  - The row IDs are read from the markers at the time of the commit, not copied from this plan.
- **Not in scope:** publishing the live view to its artifact URL (the shipping thread does that, with `--against-published`); running either row; `npm run wiki:sync`.

### Not a task here

- **The default change.** A separate PR after both on-box rows pass and the "Limits" conditions are met (decision 4).
- **A deterministic strip of unwanted text.** Only if the shadow records show a real class (decision 2); then its own issue.
- **Raising the stage-2 chunk budget** once compact is the default. Blocked on the fallback needing the full-text budget.
- **Shape F (anchored runs) or D (server pre-split)**, judged with the shadow records.

## Test plan

### Automated coverage

Listed per task above. All are Vitest server tests in the main battery (`npm run test:server`), plus `npm run test:hooks` for the knob's wiki row; no model, sidecar or network is used. No frontend behaviour changes beyond a registry-rendered settings row, so no Playwright spec is owed.

### Manual acceptance walkthrough

Steps 2 to 4 need a real local model, so they are part of the Group B row, not something to check in the PR.

1. Advanced settings → "Analyzer chunking & truncation guards": the "Stage-2 output shape" row shows `full`.
2. Set it to `compact`, analyse the Coalfall sample book on the local analyzer. The analysing view's "Attributed ~N" counter moves during each chapter. The log shows no `fallback` line for a clean run.
3. Open the manuscript view: sentence rows, speakers and scene breaks look as they do after a `full` run of the same book, and no sentence shows a `[tag]`.
4. Set the knob back to `full` and re-analyse one chapter: the log shows no `stage2-compact` line.

### On-box acceptance (owed; the rows are added by task 8)

Neither row can be run by an agent task: each needs a real model. Row IDs are taken from the register's `next-id` markers by task 8 (currently `B111` and `E123`). Both rows must pass before the default-change PR. The offline replay gate (task 2) is separate and earlier: it needs the box's handoff directory but no model, and it is recorded in `docs/testing/2366-stage2-compact-replay.md`, not in the register.

**Group B row (local analyzer, no TTS sidecar).**
*Compact stage-2 output on a real local model (#2366).* Only a real model can show whether its anchors are locatable and how much time the shape saves.
Owed:
- Control: analyse three chapters of *Ночной дозор* (include chapter 8 and one chapter over 100,000 characters) and Chapter One of an English book twice in `full`. Copy the outbox files after each run. Record speaker agreement between the two runs' raw replies per chapter, computed with the comparison function.
- `shadow` on the same chapters and on *The Coalfall Commission*. Record per chapter, from the shadow records: validation pass rate, runner retries, reject reasons, boundary agreement, speaker agreement, words newly spoken (the count, and the text grouped by kind: heading, epigraph, bracketed text, import residue, ordinary prose; for rejected replies, inside or outside a speech span), output tokens (`onUsage`) and generation seconds (`evalDuration`) for each shape.
- `compact` on the same chapters. Record wall clock per chapter, the count of `fallback` log lines, and the narrator share against the `full` run. Run the manual walkthrough's steps 2 to 4.
- From the shadow records: the segment-count ratio of validated calls (to set V8) and the share of `anchor-ambiguous` and `anchor-not-found` rejects (to judge the four-word anchor).
- CJK leg: `shadow` on `the-coalfall-commission.zh.md` and `.ja.md`. Record the same figures.
- Endpoint leg: `shadow` then `compact` on one English and one Russian chapter through an OpenAI-compatible endpoint (llama-swap or llama.cpp), with structured output on and off. Time is the record's wall clock per call.
- With `prompt.sentenceAttribution` forked and the knob at `compact`, after clearing the handoff directory: the skip line appears once and no `stagec2-ch*` file is written.
- Pass: speaker agreement in shadow is no more than one point below the control; at least 90% of calls validate; generation time per validated call (`evalDuration` on Ollama, wall clock on an endpoint) is at least 45% lower; no chapter's narrator share moves by more than two points; no stored sentence carries a `[tag]`. The "words newly spoken" list is a report for the owner (decision 2), not a pass bar. The CJK and endpoint legs are reported against the same bars and are conditions on the default-change PR.
Setup: the eGPU box, local analyzer at its usual context size (model recorded), `analyzer.evalStats.enabled` on, structure engine on, `allowCloudFallback` off. Criteria: this plan, "Shadow mode", "Limits" and "Rollout"; run sheet `docs/testing/2366-stage2-compact-onbox-acceptance.md`.

**Group E row (no GPU; a Gemini API key).**
*Compact stage-2 output on Gemini (#2366).*
Owed:
- Control, `shadow`, then `compact` on *The Coalfall Commission* and one *Ночной дозор* chapter, with `analyzer.gemini.structuredOutput` at its default `json` and again at `schema`.
- Record the same figures as the local row, with output tokens from the record's `onUsage` figure and time as wall clock per call, plus any `RECITATION` block in either shape and the runner-retry count in `json` mode.
- Pass: the same agreement and validation bars; output tokens at least 45% lower; no new block reason.
Setup: any machine, a Gemini key, the analyzer engine set to Gemini. Criteria: as the Group B row.

## Out of scope

- Changing who segments (shapes D, E, F).
- Chunk-budget changes.
- The emotion, instruct, script-review and stage-1 passes.
- A roster-legality filter on `who` (today's `reconcileSentenceCharacterIds` path is unchanged).
- Any change to stored sentences, the analysis cache version, or `openapi.yaml`.
- The aligner's own known residuals (`aligner.ts:377-385`, `:417-429`) and its handling of tagged bodies.
- Changing what the parsers tag, or adding fullwidth-punctuation detectors (`audio-tags.ts:26-30`).
- Changing the default (a later PR).

## Self-check: what this plan has not verified

Every `file:line` above was read against `main` at `a773c610` on 2026-12-04. The following are assumptions not confirmed in code or by measurement:

1. **Token shares.** Finding 2's 36 to 53% and every per-entry figure are bounds and hand counts. No tokenizer was run, and whether the skill was prompt-cached in the measured call is unknown.
2. **Entry count of the measured call** (about 330) is inferred.
3. **A model can copy four words more reliably than a whole sentence.** Plausible, unmeasured. If local models mangle anchors often, the fallback rate eats the saving. Shadow mode measures it; the replay does not.
4. **Body line structure.** V6 treats a line break as a paragraph boundary. A source whose paragraphs are hard-wrapped across lines would fail V6 on every call and always fall back. Safe, but no saving. Not checked against the PDF and MOBI parsers; the replay over real books will show it.
5. **What the 0.65 to 1.0 coverage of healthy chapters consists of.** Part of it is now explained: `words()` drops tags from both sides, so tags are not it. The rest is unmeasured.
6. **Bracketed text outside the closed vocabulary** stays in rebuilt text and is spoken, where the model used to be told to drop any `[tag]`. The Group B row reports it as its own kind.
7. **Single-word keys cost one token each** on the local and Gemini tokenizers.
8. **Structured decoding accepts the compact schema** on Ollama, llama.cpp and Gemini `schema` mode. Not sent to a server; the on-box rows cover it.
9. **Model ids on the single-call path.** Today they are "untouched" (`stage2-chunk.ts:489`); compact assigns 1..N. No consumer was found that needs model-chosen ids, but the search was by reading, not by test.
10. **V8's 0.6, the four-word anchor, the eight-character CJK anchor and the replay's 5% and 10% bars** are starting values with no calibration behind them.
11. **`buildNormalizedMap` drops combining marks and folds `ё`.** An anchor that differs from the source only in those ways will bind. Intended, and matches alignment today, but an anchor is not a byte-exact proof.
12. **How long handoff files survive on the box.** Each key holds only its latest call, and whether the operator's `server/handoff/outbox` currently holds 100 usable full-text replies was not checked (the directory is on the box, not in the repo). If it holds too few, the gate needs fresh `full` analyses first.
13. **The boundary rule's step 2 on a closing quote.** A segment that follows a closing quote directly, with no space (`"Go," she said` has a space; `"Go,"she said` does not), would pull the closing quote into the next segment. Task 1 added the cases and restricted step 2 to opening marks.
14. **How the run sheet forces a stage-2 call on an already-analysed chapter.** The plan requires it and names the confirmation (a fresh inbox file) but did not trace which UI action guarantees it.

## Ship notes

(Filled in when status flips to `stable`, by the default-change PR.)
