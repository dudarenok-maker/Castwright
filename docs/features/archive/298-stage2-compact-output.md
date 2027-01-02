---
status: stable
shipped: 2026-12-30
owner: null
---

# Compact stage-2 output: server-numbered units (#2366)

> Status: stable, shipped 2026-12-30 (see "Ship notes"). Revised 2026-12-11 for shape D ("numbered units"), after the first shape (B-trim) failed its real-book replay gate; revised again the same day after an adversarial review (15 findings) and an offline calibration of the shift check (`C:\Claude\2366-replay-data\shiftcal\shiftcal-report.md`, outside the repo). Design of record: [`docs/superpowers/specs/2026-12-11-stage2-numbered-units-design.md`](../../superpowers/specs/2026-12-11-stage2-numbered-units-design.md). PR A (the B-trim rebuild and the offline replay) is merged and stays as an offline instrument. PR B (tasks 3 to 13 below) merged on 2026-12-12 (#5726), with the default then `full`. **The default is `compact` since 2026-12-24; see "Decision 2026-12-24: on by default".** **Its first on-box run failed the go bars; see "Revision 2026-12-24" for the fix (tasks 14 to 18, built). A chapter with line breaks inside its paragraphs runs full text unless it is English and its lines can be joined ("Wrapped text").** The owner chose the one-word drift echo on 2026-12-11 ("Owner decision: drift echo").
> Key files: `server/src/routes/analysis.ts` (`attributeChapterStage2`, the two stage-2 prompt builders), `server/src/analyzer/stage2-units.ts` (new), `server/src/analyzer/stage2-compact.ts`, `server/src/analyzer/stage2-chunk.ts`, `server/src/analyzer/dialogue-structure/parser.ts`, `server/src/analyzer/dialogue-structure/types.ts`, `server/src/handoff/schemas.ts`, `server/src/handoff/protocol.ts`, `server/src/analyzer/runner/transport-analyzer.ts`, `server/src/analyzer/runner/stage-runner.ts`, `skills/audiobook-sentence-attribution.md`
> URL surface: none (analysis pipeline; one new row on the Advanced settings page, group "Analyzer chunking & truncation guards")
> OpenAPI ops: none. `Sentence` in `openapi.yaml` is unchanged.
> Issue: [#2366](https://github.com/dudarenok-maker/Castwright/issues/2366)

## Summary

Stage 2 asks the model for one JSON entry per sentence **including the sentence's full text**, so annotating a book means regenerating it. On the one measured call (issue #2366, local `qwen36-cw-iq4-32k`, *Ночной дозор*) the model wrote 13,720 output tokens against 7,910 input, and generation was 99.1% of the call.

This plan adds a second output shape, on by default, for the languages `UNIT_LANGUAGES` lists for the analyzer engine in use when the chapter starts (`en`, `de`, `es`, `fr`, `ja`, `zh`, `ru` for `local`, `en`, `de`, `es`, `fr` for `gemini`, `en` for `openai`; see "Decision 2026-12-29"), used only while the structure engine is on, and only for chapters without line breaks inside their paragraphs or, since #6301, chapters of any book format whose broken lines can be joined (see "Wrapped text"). The server splits each stage-2 call's body into numbered **units** (the dialogue-structure parser's speech/tag/narration spans, then sentences inside each span), shows them to the model as numbered lines, and the model answers one positional tuple per unit, in unit order: `[n, w, who]` (`n` is the line's number; `w` echoes the unit's first word, to catch a shifted reply), plus an optional third element of extras (emotion, confidence, and a `split` for a unit that holds two speakers). The server rebuilds `SentenceOutput[]` from its own body slices, so nothing downstream changes. A reply that fails any check is discarded whole and that one call is repeated in today's full-text shape. Every other language, every wrapped chapter that is not joined, and every call while the knob is `full`, is today's full-text call, byte-identical.

The default is `compact`, for the languages `UNIT_LANGUAGES` lists for the engine; `full` is the opt-out.

## Decision 2026-12-24: on by default

The owner decided on 2026-12-24 to change the default from `full` to `compact` now, ahead of the on-box re-run, instead of in a later PR once the rows pass. It applied to every engine, Gemini included, because the knob is global (Gemini was taken out on 2026-12-25; see the next section). The decision changed neither the gate nor the fallback (the wrapped-text rule was added to the gate after review), and the eval harness still passes `outputShapeOverride: 'full'`.

What is known at this point:

- The previous shape, without the unit number, failed its first on-box run.
- The numbered shape had then only been measured by an offline replay harness on the local model, and never sent to Gemini.
- Rows B112 (local) and E125 (Gemini) were still owed then; both were discharged 2026-12-29 and removed from the register (run sheet, section 7). B112 checked a live default instead of gating a flip; since 2026-12-25 E125 did not (see the next section).

## Decision 2026-12-25: Gemini keeps full text

The owner decided on 2026-12-25 that the units shape is not used on the Gemini analyzer engine, until the full format test (#6180) says otherwise. In the #6180 pilot, Gemini's short replies for both English passages were rejected and redone in full text (9 of 12 passages over six languages had a rejection); one English passage went from 14 s to 27 s, the other from 92 s to 57 s. `UNIT_LANGUAGES.gemini` is empty, so `compact` and `shadow` both run full text on Gemini. The knob's values and default are unchanged, and `local` and `openai` keep `en`.

The format follows the engine in use when a chapter starts. A local or endpoint run that falls back to Gemini asks for full text from then on, whether phase 0 or phase 1 made the switch; a chapter already running at that moment may finish in the format it started with. A Gemini run has no fallback.

## Decision 2026-12-29: languages set from the #6180 test

`UNIT_LANGUAGES` is set from the measurements of the format test (#6180, [plan 308](308-stage2-format-matrix.md)) and, for Russian on the local engine (added 2026-12-30), of the #6593 comparison ([plan 308, "Russian"](308-stage2-format-matrix.md#russian-on-the-local-model-2026-12-30-6593)). It replaces the empty `gemini` list of "Decision 2026-12-25". The format still follows the engine in use when a chapter starts, so after a fallback a chapter gets the short format only if its language is on the new engine's list.

| Engine | Languages | Note |
|---|---|---|
| `local` | `en`, `de`, `es`, `fr`, `ja`, `zh`, `ru` | `ru` added 2026-12-30 (#6593) |
| `gemini` | `en`, `de`, `es`, `fr` | Japanese and Chinese stay on the full format: `ja` saved no time (14 of 38 replies rejected and redone), `zh` lost more text (0.68% against 0.33%) and scored -5.19 |
| `openai` | `en` | not measured; `en` by the owner's decision |

On English, the short format took about 22% of the time of the full one on the local model and about 21% on Gemini. Gemini results of the test (score of the short format against the full one): Spanish +1.38 (short took 42% of the time of the full one), French -0.26 (40%), German +1.99, English -0.58 over all 119 passages (+0.77 on the first 60, where the test stopped). Joining wrapped lines (#6301) stays English only, so a wrapped chapter in another language runs full text.

## Decision 2026-12-30: strict mode for Gemini's short replies (#6658)

The owner decided that the short stage-2 reply is sent to the Gemini API in structured-output mode `schema`. `analyzer.gemini.structuredOutput` has the value `auto`, its default, for this.

The rule:

- Only the short stage-2 call. Stage 1, the long stage 2 (a fallback included), emotion, script review, escalation and persona go out as `json`.
- Only model ids that start with `gemini-`. Gemma models on the same API stay on `json`: strict mode is not proven there.
- Only under `auto`. `schema`, `json` and `off`, chosen in Settings or by `ANALYZER_GEMINI_STRUCTURED_OUTPUT`, apply to every call, the short one included.
- `auto` is turned into a real mode in one place (`geminiStructuredModes`, `server/src/analyzer/capabilities.ts`). No transport, capability record, pre-run check or reuse key sees it.
- A normal model Test of a `gemini-` model under `auto` probes `json` and `schema` (one request more), and shows each verdict. If it recorded `schema` as rejected at the reasoning level in use, the short call uses `json`; the next Test probes `schema` again. The pre-run check still refuses a recorded `json` rejection.
- Ollama and OpenAI-compatible endpoints are unchanged.

An invalid-output error names the mode the call used. Under `auto` the run label of a `gemini-` model reads `json (short replies: schema)`, and the format matrix records `json, units schema` in its result header.

What was measured:

| Figure | `schema` | `json` |
|---|---|---|
| Malformed short replies | 0 of 62 | 6 of 39 |
| English speaker accuracy (35 passages, `gemini-3.5-flash-lite`) | -0.24 points against `json`, 95% interval -1.23 to +0.46 | |
| Time (24 passages, `gemini-3.1-flash-lite`) | 1.06x of `json`, 10% more output tokens | |
| Japanese rejected replies | 5 of 36 | 14 of 37 |

Japanese and Chinese stay on the full format on Gemini, so the rule does not touch them today. Speaker accuracy in Japanese in strict mode is not measured; it has to be before Japanese gets the short format there.

German, Spanish and French, 8 passages each, both modes side by side on `gemini-3.1-flash-lite`: no short reply was rejected in either mode. The typical passage took 0.98x, 0.83x and 1.03x as long in `schema`. The two modes gave a different speaker to 0.1%, 0.3% and 1.4% of the text; which one was right was not read. In one French passage, from a novel told in the first person, `schema` gave about six more short lines to the narrator in 3 of 3 runs. That crossed the 60% limit of the dialogue-collapse check, so the calls were repeated and the passage took 6 or 7 calls instead of 2.

`gemini-3.6-flash`, `gemini-3.5-flash` and `gemini-3-flash-preview` accepted the schema in a single small request each. `gemini-3.8-flash` did not answer in time, twice. If a model refuses the schema during a run, the run stops with the "analyzer rejected the request" error, as for any mode; setting the mode to `json` avoids it.

## Revision 2026-12-26: cast order, and the text before the numbered lines (#6294)

Where this section and an older one disagree, this section wins.

**Why.** The short format gave whole parts to the wrong character in some passages. Two differences between what the two formats give the model were tested on 120 English passages (share of speech words attributed to the right speaker):

| Variant | Right |
|---|---|
| long format | 89.81% |
| units, as built on 2026-12-24 | 86.20% |
| units, cast in its original order | 86.66% |
| units, original order, the text as prose before the numbered lines | 90.97% |

The last variant is +1.16 points over the long format (95% interval +0.21 to +2.31). It writes 14 output tokens for every 71 the long format writes (20%), takes about 23% of its time, and reads 23% more input tokens. The order change alone did not help, and prose with the mention order was never tested, so exactly the tested combination is built.

**Caveats.** 20 of the 120 passages were used to pick the candidates. On the other 100 the figures are: long 90.18, units as built on 2026-12-24 90.89, this variant 91.18, so most of the gain over the earlier units shape comes from the 20. The passages are cut mid-scene, so a real chapter's figures may differ.

**What changed.** Both units prompts list the cast in its own order, as the long format does (the most-named-first order and `orderRosterByMentions` are gone). Both give the call's own text as the book prints it, inside `<text>` tags, and then the numbered lines. The wording is the measured one; a change to it needs a new measurement. The skill file and the long-format prompt are unchanged, and there is no knob.

**Sizing.** Chunk budgets are still sized from the body. The units prompt is longer than the long-format one, so a limit can refuse it where the long-format call fits. A tokens-per-minute limit counts input only; our limiter refuses such a request before sending it (after a schema retry, the first request has already been sent and answered). An endpoint can also refuse it itself: an input cap, or a server that checks prompt plus `max_tokens` against the context when a manual Max output tokens value is set. Both now run that call in full text (`fallback reason=over-tpm`, and `over-limit` for a 413, whatever its text, or a 400 that `namesContextOrTokenLimit` recognises). Any other error still fails the call, including a size refusal sent as a 400 the recogniser has no pattern for, or as another status. The fallback target's size guard still measures the numbered lines alone.

## Revision 2026-12-28: a reply that is right but written differently (#6490)

A repeat in the long format cost 112 to 148 seconds a passage in the PDF run of #6301 (a passage answered in one call took 20 to 24), so these replies are now read. Where an older section disagrees, this one wins.

An unknown speaker is handled as before (U2); reading a reply that names a person the cast lacks is a separate issue (#6546).

- **A mark as echo (U5).** An echo with no word is `own` when its unit opens with that mark. If a neighbouring unit opens with it too, it proves nothing and counts neither for nor against, but only in runs of at most 3 (`SILENT_RUN_LENGTH`) and on at most a fifth of the call's units or 3, whichever is more (`SILENT_SHARE`). Beyond either limit these echoes are strays.
- **The echo in Chinese and Japanese.** The echo is two characters, so a reply with one of the two right and in place counts as its unit's own. If a neighbouring unit is just as close it is silent, under the same two limits; an echo that fits a neighbour exactly still counts for the neighbour. An echo of one character counts when the unit starts with it and neither neighbour does. A split is looked up by characters. The local list includes zh and ja since 2026-12-29.
- **Broken brackets.** A reply that does not parse or does not validate is read line by line, before the second request (`readUnitsLineByLine`): every number exactly once, every id clean, and the text ending in `]` or `}` so a cut-off reply is never complete. A line with `e` or `c` after `split` is read only when they sit inside the split's own braces and those are complete; otherwise nothing says whose they are, and the reply is not read. All later checks still run.
- **A split that splits nothing (U3)** is ignored: it starts as its own line or the next line starts, or both speakers are the same. A start longer than that line must be how the text goes on. The line keeps its own `who`.
- **A split found nowhere (U3)** is dropped, within `echoStrayLimit(N)` per call, and its line is marked for review (confidence 0.5, set after the structure engine). Beyond the limit the reply is rejected `split-not-found`.

A reply accepted by these rules can still be too narrated and get the second opinion of "All dialogue given to the narrator" (#6494). If the first reply is kept, its dropped split's line stays marked; if the second is kept, no mark goes over to it.

Measured on the saved English, German, Spanish and French replies of #6180 (Chinese and Japanese units are not on this branch), this branch against its base:

- Rejections fall from 20 to 8 of 332 (local) and from 61 to 10 of 291 (Gemini). No reply accepted before is rejected, or differs in any field of any sentence (542 replies).
- Speakers moved by one line over a stretch are caught, over all accepted replies, in 97.8% of cases at 3 lines (base 98.6%), 99.8% at 5 (base 99.8%) and 100% at 10. On the newly accepted replies alone: 91.5% at 3 lines and 100% at 5 and 10.
- The 10 versions of saved Spanish and French replies with speakers moved inside a long run of quote-mark echoes are all rejected.

## Revision 2026-12-30: names in the other alphabet (#6593)

On real Russian runs with a local model, a roster id was Cyrillic and the model wrote it in Latin letters, or half in each. Both spellings are natural, because the stage-1 prompt asks for romanised ids. A reply with more than `echoStrayLimit(N)` such lines was rejected `unknown-speaker` and redone in the full format; under the limit the unknown id was kept as the speaker.

`resolveReplySpeakers` now reads such an id a second time, with the Cyrillic letters of both the reply's words and the roster's forms romanised (English style: ж zh, х kh, ц ts, ч ch, ш sh, щ shch, ю yu, я ya, й and ы y, ё and э e, ъ and ь nothing; Ukrainian і i, ї yi, є ye, ґ g; Belarusian ў u). The rules of "A shortened name is read first" (#6489) are unchanged, and:

- The second reading happens only when no member holds the id's words as written. An id that resolves as written, or that several members hold, is not read again.
- Two members whose names romanise alike (`Сёмин`, `Семин`) leave the id unknown.
- Whether a word is a title, an article, a relation or an initial is read from the word as written, and from the roster word it stands for: `yu` does not name the initial `Ю.`.
- For a member whose name or alias is written in Cyrillic, Russian titles, ranks, relations, roles and words for a person (`капитан`, `мать`, `старик`) are no personal names, in Cyrillic or romanised (`kapitan`, `mat`). A surname can be such a word (`Иван Князь`), so a first name still names him. A form of address before one surname (`Господин Орлов`, `Миссис Уэстон`) takes that word to name its member, as `Mr. Weston` does; a rank does not (`орлов` names `Капитан Орлов`). A name with a relation that a genitive follows (`Мать Веры`, `Младший брат Орлова`) matches whole only, like `Vera's Mother`; so does `Брат Иван`. Replayed over the saved short replies of plan 308 (no model call), no speaker id changed in any language.
- No other script is romanised, and there is no fuzzy match. Another romanisation (`yekaterina` for `Екатерина`, `bely` for `Белый`) stays unknown.

Stored cast ids are not matched this way: `server/src/util/safe-id.ts` and `buildCastResolver` are unchanged, and plan 219's choice against transliteration there stands. This reading has not been measured on its own; the second half of the Russian comparison ran with it (below).

**The echo must be a word in Russian.** A Russian spoken line opens with a dash, and a local model often copied the dash as the first word, on every dash line of a reply. A dash proves nothing beside another dash line, so the reply was rejected `echo-mismatch` and redone in the full format: 9 of 46 replies in a measured run, and in the 6 that could be checked every line that gave a real word was in step. The check is unchanged. Instead, a Russian call sends `stage2UnitsWordGrammarSchema`, the units grammar with a pattern on its strings: none may begin with a space or punctuation (every unit holds a word, and a speaker id begins with a letter or digit). Every other language sends the grammar unchanged, because its accuracy was measured with it. Ollama 0.40.26 accepts and enforces the pattern; Gemini's adapter drops it. So a Russian line that opens with an inline audio tag (`[sighs]`) is now echoed by its word, not by the tag. The pattern's effect on its own is not measured. With it and the romanised ids, 0 of 75 short replies were rejected over the 60 passages of the Russian comparison, against 11 of 46 (9 `echo-mismatch`, 2 `unknown-speaker`) over its first 30 passages without them ([plan 308, "Russian"](308-stage2-format-matrix.md#russian-on-the-local-model-2026-12-30-6593)).

## All dialogue given to the narrator (#6494)

Now and then a reply gives every spoken line of a passage to `narrator`, in either format. The #2325 guard cannot see it where dialogue is quoted, because it needs a dash marker. A second measure now sits beside it (`server/src/analyzer/stage2-quoted-speech.ts`). It is not part of the coverage verdict: it buys one second opinion. The dash guard, its numbers and its tests are unchanged.

**The measure.** The source text is read by the dialogue-structure parser. A speech span counts when its paragraph has a tag or has no narration, or when the text inside the marks ends like a sentence (a comma is not enough: American typography puts one inside a quoted title). A span goes to whoever speaks most of its letters in the reply; `narrator` and `char-narrator` are the narrator. **Breach: at least 8 such spans, and more than 90% of them on the narrator.** It is off for a language with no conventions table and for a cast of only the narrator.

**What happens on a breach** (`runStage2ChapterChunked`, per section, and only for a reply the coverage check accepted):

- The section is asked for once more, in the full format: one analyzer call, with no coverage retries and no "re-analysing" line in the job log. The transport may repeat its request once (schema retry, `runner/stage-runner.ts`), and the local Ollama transport sets no time limit, so a call that hangs there holds the chapter until the run is stopped.
- The second reply is kept only if all of these hold, else the first is:
  - it passes the coverage check;
  - it gives more of the clear spoken lines to people in the cast than the first;
  - it places at least as many of those lines;
  - its coverage ratio (words given against words in the source) is no further from 1 than the first's, so a reply that gives less of the text or gives lines twice does not win by it.
- In a kept second reply, each sentence whose speaker the run would later move to the narrator is put there at once (`remapCjkHonorificIds`, then `reconcileSentenceCharacterIds`, against the cast the prompt listed), so it adds nothing to the drift count. An id that only `cast.json` holds, or an `unknown-male` / `unknown-female` bucket not in that cast, is moved too.
- In a chapter of several sections, later sections are called as if there had been no second reply. If the stitched chapter fails its check with a second reply in it (a reply that repeats the context before it, say), the first replies are put back.
- A call that fails costs only its time, and a user abort still aborts. One log line says which reply was kept, why, and how many sentences were moved (`[analysis:narrated-dialogue]`). A shadow record holds `narratedDialogue` for the units reply.
- A reply that fails any other check goes the existing way, re-split included.

**Which text it reads.** The text the joiner ("Revision 2026-12-26", below) gives, so that speech running over a line end is counted:

- short format, lines joined (English wrapped chapter): the joined body;
- the long format after that (second opinion, fallback, knob change): the same joined body, which is also what the model was sent;
- long format from the start: the model is sent the stored body, and the check joins a copy of it (English only);
- not joinable (another language, or the joiner refuses): the stored lines, where a quotation that runs over a line end is not counted.

**Why the full format and not a second short call.** On the passage that fails most (R-13-2) a second short call succeeded about 1 time in 3 and costs about 22 s; all three saved full-format replies of it were good, at about 110 s.

**Calibration** (1283 saved replies of #6180 and #6301 as the model gave them, before the structure engine; local and Gemini, both formats, six languages: en, de, es, fr, ja, zh; Russian has no data). Replies by share of clear spoken spans on the narrator:

| Replies with | 60% or less | 60-70% | 70-80% | 80-90% | over 90% |
|---|---|---|---|---|---|
| 8 or more clear spans (1053) | 1026 | 6 | 3 | 0 | 18 |

230 replies had fewer than 8 and are never judged. Replies saved only after the structure engine are left out: the engine moves the tagged lines off the narrator, so their figures are lower than what the live check reads (R-13-2 reads 32/32 as given and 81% after the engine). The 18 over 90%:

| Passage | Replies | Narrated / spans | Judged |
|---|---|---|---|
| R-13-2 (en, short) | 6 | 32/32 | failed: the full format gives speakers |
| ja-32941-03, -06, -34013-06, -34158-03 | 5 | 12/12 to 29/29 | failed: other replies give speakers |
| zh-23910-02 (Gemini, full) | 2 | 44/45, 45/45 | failed: local gives 2/45 |
| fr-2419-05 (local) | 2 | 18/18 | failed: Gemini gives 0/18 |
| zh-25187-05 (local) | 2 | 14/14 | unsure: Gemini names a speaker for 3 of 14 in one format |
| R-17-11 (en, short) | 1 | 17/17 | rightly narrated: tagged dialogue whose speakers are not in the cast it was given |

**When it asks and need not.**

- A scene between people who are not in the cast (R-17-11). The second reply is kept only for the lines it gives to someone in the cast.
- Quoted titles or headlines standing one per line, titles with a full stop inside the marks, and lists opened with dashes. The saved replies are nearly all from novels, so how often this happens is not known.

Each costs one full-format call per section (about 2 minutes) on each analysis.

**What is compared.** Counts, not text: the spoken lines the second reply places and gives to the cast, and the number of words it gives. A reply that left out one paragraph and gave as many words twice elsewhere would pass if it also passed the coverage check.

**Known misses.**

- Failures with fewer than 8 clear spans (seen at 5 and 7), and a chapter whose sections are each under 8.
- A reply that names a speaker for a tenth of the lines or more.
- A good second reply that is refused. A short reply gives exactly the source's words, so a full reply after it wins only if it does too. Of 525 saved pairs (short reply and full reply of the same passage and model, both passing the coverage check), 78 full replies, about 1 in 7, would be refused: 34 place fewer spoken lines, 32 give fewer words and 12 give more. 33 of those 44 are within 1% of the source. On one saved Japanese passage (`ja-32941-06`) the refused reply named 9 of 12 lines and also gave three speeches twice, so the passage stays with the narrator.

## Revision 2026-12-26: joining wrapped lines (#6301)

> Status: built. The rule (`server/src/analyzer/wrapped-lines.ts`) is used by the structure engine and script review (#6303, next section), and by the short format, for every book format since 2026-12-27 (#6301, "Which sources are joined"). An independent check on 2026-12-26 refuted several statements in this section; they are corrected below.

### The structure engine on wrapped chapters (#6303, built)

**The bug.** The structure engine took every stored line for a paragraph. A quotation that runs over a line end has no closing mark on its line, so it was read as narration, and the engine gave its speaker to the narrator. That also happened below the alignment floor, and script review told the model `[structure: narration]` for the same lines. It did not depend on the reply format, the analyzer or the model. So **the long format on the stored lines was never a safe fallback.**

**The fix.** `structureText(body, conventions)` decides which text a chapter's structure is read from. The engine, the second pass and script review use its answer and never mix offsets of the two texts. Prompts, chunking, the coverage guard and the stored text still use the stored body.

| Chapter | Structure read from | Finding no quotation |
|---|---|---|
| `hasWrappedLines` is false | stored body | means narration, as before |
| English, joined by the rule | joined text | means narration |
| Any other, `breaksAreWraps` is true | stored body | proves nothing |
| Any other, `breaksAreWraps` is false | stored body | means narration, as before |

Where it proves nothing, the model's speaker stays, with reason `wrapped-unproven:<id>`, confidence 0.65 and a flag, and script review gets no narration note. A closed quotation with a named tag still counts. So does a tag that holds no stray quotation mark. A tag that holds one (`was quite dark,” said Marlow.`) may contain the end of a split quotation, so it does not count.

**Measured** through the real engine, with replies that name every speaker correctly. The true paragraphs come from another edition of the same book. Held-back books, chapters of 2,000 characters or more:

| Chapters | Count | Spoken pieces | To the narrator before | After | Narration notes before | After |
|---|---|---|---|---|---|---|
| `.txt`, joined | 151 | 23,629 | 64.42% | **0.17%** | 64.42% | 0.17% |
| `.txt`, refused | 26 | 3,311 | 71.52% | **0.12%** | 71.52% | 0.12% |
| PDF, joined | 488 | 73,634 | 45.93% | **0.33%** | 45.93% | 0.33% |
| PDF, refused | 90 | 19,112 | 50.03% | **0.10%** | 48.62% | 0.10% |

The target was at most 1% in each group.

**Per book it is not met everywhere.** Books whose joined chapters stay above 1%, both halves: four PDFs (2.59% of 5,602 spoken pieces, 1.39% of 1,511, 1.27% of 12,012 and 1.15% of 9,045) and one `.txt` (1.18% of 2,369). The PR review, with its own harness, found five PDFs above 1%: 2.6%, 1.6%, 1.4%, 1.3% and 1.2%. The largest cause it traced is step 2 of the rule: a line under 80% of the column always breaks, also inside a quotation.

**Single quotation marks.** The first version followed only double marks from line to line. Speech in `‘…’` then went to the narrator where a full line ended a sentence inside it. In the Coalfall Commission, set in single marks and wrapped at every width from 55 to 85, that was 4.51% (8.43% at the worst width) without blank lines between paragraphs, and 0% with them. Now it is 0% in both layouts, in `‘…’`, `“…”` and `"…"`. The one held-back PDF that prints its dialogue in `‘…’` went from 6.42% to 0.25% (810 pieces); that is the whole change from 0.40% to 0.33% in the table. No other book got worse.

**Speech in straight `'…'`** was not found at all when this was built, in intact books as much as in wrapped ones (178 of 178 Coalfall pieces to the narrator). It is read since #6321: see "Straight single quotation marks" at the end of this plan.

**What it costs.** With a reply that gives all narration to characters, the engine used to put nearly all of it right. In joined chapters it still does (99.9%). In refused ones it does not:

| Refused chapters | Narration put right before | After | Tags put right before | After |
|---|---|---|---|---|
| `.txt` (2,927 and 1,569 pieces) | 100% | 0% | 100% | 22.12% |
| PDF (33,591 and 6,880 pieces) | 94.06% | 0% | 89.62% | 34.19% |

**Intact books.** `hasWrappedLines` is also true for many chapters with whole paragraphs. In other languages the main reason is one paragraph per line: `。` and `」` are not among its sentence ends. `breaksAreWraps` keeps those chapters on the old decisions. It asks for at least 8 unended lines with no blank line after them, of which at least 60% reach 80% of the column. The two numbers were set once, before the first run, and not changed after it. Chapters for which both tests are true:

| Books | Hard-wrapped, should be true | Whole paragraphs, should be false (blank lines / one per line) | `hasWrappedLines` alone on whole paragraphs |
|---|---|---|---|
| German | 69 of 72 | 0% / 1.4% | 6.9% / 56.9% |
| Spanish | 232 of 294 (79%) | 0% / 0.3% | 1.4% / 41.5% |
| French | 378 of 382 | 0% / 0% | 0% / 3.1% |
| Russian | 3 of 4 | 0 of 4 / 0 of 4 | 0 of 4 / 2 of 4 |
| Chinese | 100 of 100 | 0% / 0%; as stored 3 of 70 | 0% / 58.0%; as stored 50 of 70 |
| Japanese | 19 of 23 (83%) | 0% / 0%; as stored 0 of 94 | 0% / 60.9%; as stored 94 of 94 |

The German figures, here and under "Remaining misses", were measured before #6682, when a line ending in `“` or `«` counted as unended. They have not been measured again.

Checked once on books not used for that run: 62 of 66 Italian, 40 of 42 Dutch, 33 of 37 Finnish and 71 of 119 Portuguese hard-wrapped chapters are found, and at most 1.5% of the same chapters with whole paragraphs. (These languages have no structure engine; they only test the rule.) Of the owner's Russian books, 94 of 94 PDF chapters are found and 0 of 195 EPUB chapters, where `hasWrappedLines` alone is true for 108.

**Intact English books.** `hasWrappedLines` is true for 450 of 2,483 library EPUB chapters (18%), 22 of 2,370 Standard Ebooks and 592 of 5,699 Gutenberg MOBI chapters. All 22, 480 of the 592 and all 450 keep their old decisions (at least 21 of the 450 are not intact, see "Remaining misses"); two are joined and lose nothing. The other 110 count as wrapped: 96 of them are chapters of Shakespeare, 11 of Coleridge's poems. With a reply that gives every piece to a character, they lose 87,509 of 87,580 corrections to the narrator. That is a worst case and mostly not a loss: 76,385 of these are in plays, where all but about 13,900 (speaker names and stage directions) are lines that a character does speak. The remaining 11,124 are verse and non-fiction, where the correction was right.

**Remaining misses.** A wrapped chapter that `breaksAreWraps` does not find behaves as before #6303:

- Hard-wrapped text: Spanish 21% of the chapters, Japanese 17%, German 4% (measured before #6682), French 1%, Russian 1 of 4 (none in the PDFs).
- Library EPUBs that were made from a line-broken copy: each printed line is a paragraph of its own, with a blank line after it. At least 21 of the 450 chapters above are like this, in 4 books. The rule refuses them (`no-evidence`), and `breaksAreWraps` does not see them, because it leaves out lines with a blank line after them. They lose dialogue to the narrator as before.
- English PDFs: 49 of 616 refused chapters, in 24 books, mostly because the line width is uneven (39 of the 49). They hold 0.7% of the text of all wrapped PDF chapters and 0.3% of its opening quotation marks. **How much of their dialogue goes to the narrator is not known:** 19 are in books whose EPUB is no reliable truth, and of the others only one could be scored (44 of 107 spoken pieces to the narrator, 41%). Expect the old rate there.

**Unwrapped chapters** decide exactly as before: the old and the new code gave the same engine output and the same notes on every chapter compared for which `hasWrappedLines` is false (9,488 English, about 1,600 in the six other languages).

**Other readers of the stored lines.** `attribution-eval/run-eval.ts` goes through `buildStructureEvidence`, so it is covered. `store/attribution-health.ts` still parses the stored lines, but only counts. `legibility.ts`, the coverage guard's dash check and `scene-breaks.ts` read lines too and change no speaker. `applyNarratorDefault` and first-person detection do not read the body.

Books analysed before the fix need a new analysis.

### Which sources are joined

One rule (owner decision, 2026-12-27: "we don't want to have different pathways for different book formats"): an English chapter with line breaks inside its paragraphs gets the short format on its joined lines when `joinWrappedLines` accepts its text. The file type is not asked. PDF, `.txt` with or without blank lines between paragraphs, `.md`, EPUB and MOBI take the same path, and so does a caller that names no format. A chapter the rule refuses (`no-evidence`, `uneven-width`, `verse`, `still-wrapped`) stays on the long format. `structureText` already joins every format this way (#6303), so the structure engine and the short format now agree.

**What was not met or not measured when this was decided:**

- **PDFs** miss three join limits: L1 99.48, L2 98.54, L3 98.13 against 99.5 (the independent check), and L4 (see "Results").
- **Plain text without blank lines between paragraphs** missed one limit: re-wrapped books give L3 98.16 to 98.73, mark 99.5.
- **Wrapped `.md`, EPUB and MOBI** were not measured. Of 1,239 EPUB chapters none is accepted.
- **The model comparison on PDFs missed its own pass marks** (limits written before the first call, model `qwen38-cw-iq3-80k`). On 118 labelled passages set as PDF pages the right speaker was named for 89.07% with the long format and 89.57% with the short one: +0.50 (95% interval -1.77 to +3.11; mark: low end -1.5 or higher). On 30 passages from real PDFs the same speaker as on the clean text was named for 90.30% and 91.17%: +0.87 (-6.44 to +8.42; mark: low end -3.0 or higher). 7 of those 30 short replies fell back to long (mark: at most 20%), all `unknown-speaker`. No sentence held a line break. Time: 221 to 50 minutes and 55 to 23 minutes. The cast lists of the 30 real-PDF passages were made by a script, stopped at 12 names and held non-names, so the 23% is not a fair figure of the fallback rate.

**The owner turned PDFs on anyway**, because the short format was not less accurate in either set and is 2 to 4 times faster. No full re-run is planned.

**Markdown block marks.** An `.md` body keeps its list marks, its table bars and the headings that are not chapter headings, so the rule reads them from the text, whatever the format. A break is kept before a line that starts a heading or a table row, after a line that is a heading or a whole table row, and before a list item. A list mark counts as one after a finished line, a colon or a dash, or inside a list; in the middle of a sentence it is a spaced dash, or a number the wrap put first. A mark that repeats (`* * *`, `- - -`), or that stands before no word, is no list mark: it is a scene break or an omission. On the 5,289 wrapped chapters of the English books in the stored corpora the block marks change 1 (PDF, a list after a colon); accepted and refused chapters are the same. Scene breaks (`* * *`, `***`, `---`) never joined.

- **Known limits of the `.txt` result.** The pooled limits hold, but not every per-chapter floor: 13 of 213 accepted held-back chapters are below one, nine of them the Project Gutenberg licence at the end of a book. Only Project Gutenberg files were measured.
- **Known limits of Markdown.** A block quote is joined into one paragraph and keeps its `>` marks inside the text. A paragraph that follows a list with no blank line is read as part of the last item, as Markdown reads it. A chapter with three or more wrapped list items that start lower-case and end without a full stop can be refused. A list item with a hanging indent is joined only when its first line stops mid-sentence before a lower-case word; otherwise the indent cuts it (step 4).

### Pass limits (written before measuring)

Books are split by name inside each source: every other book to develop on, the rest held back. A chapter counts from 2,000 characters. "Accepted" means the joined text is used and the short format runs.

- **L1, paragraph ends kept:** at least 99.5% over all accepted chapters, none below 97% (a chapter with fewer than 34 ends: at most one lost).
- **L2, wraps joined:** the same figures. A wrap left as a break counts as missed only when it changes the units (text, kind or tag evidence). Where a full-width line ends a sentence and the next line starts one outside a quotation, nothing on the page tells a wrap from a paragraph end, and either answer gives the same units. The raw figure is reported beside it.
- **L3, units:** at least 99.5% equal to the units built from the true paragraphs; no accepted chapter of 50 units or more below 97%.
- **L4, coverage:** at least 80% of the prose chapters skipped today are accepted, for Gutenberg `.txt` and for real PDFs separately.
- **L5, verse, plays, lists, one paragraph per line:** no such chapter loses more than 0.5% of its line ends (fewer than 200 line ends: at most one).
- **L6:** a chapter `hasWrappedLines` calls false today never uses joined text.
- **L7, real PDFs against the EPUB of the same book:** in accepted chapters at most 1% of units are cut inside a sentence at a line end, and no chapter of 50 units or more is above 3%.

### The rule

One pure function, `joinWrappedLines(body, conventions)`, returns the chapter with its wrapped lines joined, or a reason not to. It drops no words: only whitespace, and a hyphen that broke a word, can differ from the body.

**Measures.** Parser tags are left out when a line is measured. The **column** is the 95th percentile of line lengths in characters. A line's **reach** is its length, a space and the next line's first word, divided by the column. It is **full** from 0.8: the next word would not have fitted, so the break may be a wrap. A short line had room, so its break was meant. A **sentence end** is `.` `!` `?` `…`, or a dash cut off by a closing quote, behind any closing marks; an abbreviation (`Mr.`) or a single initial is not one.

**Layout.** If at least half of the short lines that end a sentence (next line not lowercase) are followed by a blank line, blank lines separate paragraphs (hard-wrapped text). Otherwise they do not (PDF, where a blank line is only a page end) and count as a plain line end.

**Each line end, first match wins:**

1. page furniture on either side, a line with no letter or digit (`* * *`), or a heading, list item or table row ("Markdown block marks" above): break. Furniture is a line next to a blank line, or first or last in the chapter, that holds only digits or whose text without its digits comes up three times or more in such places;
2. the line is not full: break;
3. blank-line layout, with a blank line here: break, unless the sentence is unended and the next line starts lowercase;
4. the next line is indented by two or more columns more: break, unless this line is a list item that stops mid-sentence and the next starts lowercase (a hanging indent);
5. unended, and the next line starts lowercase: join;
6. blank-line layout: join;
7. the next line opens a double quotation, and this line ends a sentence, is inside an open quotation in double marks, or ends in a colon or dash: break. The next line opens with `‘`, and this line ends in a colon or dash, or ends a sentence inside a quotation that `‘` opened: break;
8. unended, or the next line starts lowercase: join;
9. a quotation is still open, in double marks or in `‘…’`: join;
10. otherwise (a full line ends a sentence, the next starts with a capital) nothing on the page decides: break.

**Open quotations (steps 7 and 9).** They are followed from line to line, one inside another; closing one also closes what was left open inside it. `’` closes only where the parser takes it for a closing mark (`isRealCloser`), so `don’t` and `’em` do not count. `‘` opens only at the start of a line or after a space, a dash, an opening bracket or an opening mark: some books misprint the apostrophe as `it‘s`. Every kept break forgets all open quotations, so a mark that is never closed reaches no further than that.

A kept break becomes one blank line. A join is one space, except after a letter and a hyphen: a soft hyphen goes; if the chapter prints the whole word, the hyphen goes; otherwise it stays before a capital, when both halves are words of the chapter, or when the chapter does not break words at line ends (no more of its line-end hyphens match a whole word it prints than a hyphenated one).

**The rule refuses the chapter when any of these hold:**

- `no-evidence`: fewer than 3 certain wraps (unended, next line lowercase, no blank line between);
- `uneven-width`: fewer than 95% of the certain wraps are full, so width says nothing;
- `verse`: at least half of the unended lines with no blank line after them are followed by a capital;
- `still-wrapped`: `hasWrappedLines` is still true for the joined text, read with single newlines so that both its signs count.

### What each error costs

- **A paragraph end lost** is the bad one. Two speakers' lines can land in one paragraph, and the structure engine may then give the second line to the first speaker. So a doubtful break is kept.
- **A wrap kept inside a sentence** gives two sentences, two TTS calls and a pause in the wrong place. The `still-wrapped` gate bounds it.
- **A wrap kept between two sentences** leaves the text of every unit right, but not always its speaker. **Inside a quotation** it cuts the quotation in two: neither part has both its marks, so the structure engine reads narration and the speech goes to the narrator. Step 9 prevents this only on full lines; step 2 breaks at a short line even there. Outside a quotation (step 10), what can change is a tag sentence counted as narration. Both go to the narrator, but the tag may no longer name the speaker of the line before it, and that line can then get another voice.

### Results

Offline, the product's parsers, no model calls. The rule was frozen before the held-back half was scored. The five later changes are listed at the end of this section.

**Sources.** Gutenberg `.txt` (40 books), checked against the MOBI of the same book for 18 of them. The owner's PDFs, checked against the EPUB of the same book (36 English pairs in each half). Standard Ebooks EPUBs (100), re-wrapped in seven ways: fixed or ragged width, with or without blank lines, indented, cut into pages, with hyphenation. The re-wrapped chapters are a sample of one in twelve.

**EPUBs that cannot be the truth.** Some EPUBs were themselves made from a line-broken copy, or have other paragraphs than the PDF. A pair was left out when at least 95% of the full lines that end a sentence were paragraph ends in the EPUB, when over 4% of clearly short ones ran on, or when nothing matched: 19 of 36 on the develop half, 15 of 36 on the held-back half. The independent check put pairs back that had been left out; its figures are below the table. On the held-back half these tests missed one more, found only when its score came out: every chapter of that EPUB has line breaks inside its paragraphs by `hasWrappedLines`. The table leaves it out; the figures with it are below.

**Held-back half**, all chapters of 2,000 characters or more:

| Limit | Gutenberg `.txt` | Real PDFs | Re-wrapped, blank lines | Re-wrapped, no blank lines |
|---|---|---|---|---|
| L1 paragraph ends kept, 99.5% | 99.90 | **99.49, fails** | 100 | 99.66 to 99.87 |
| L2 wraps joined, 99.5% | 99.82 | **98.93, fails** | 99.97 to 99.99 | 99.60 to 99.63 |
| L2 raw, every wrap | not kept | 95.80 | 99.97 to 99.99 | 97.69 to 97.80 |
| L3 units, 99.5% | 99.80 | **98.62, fails** | 99.97 to 99.99 | **98.16 to 98.73, fails** |
| L3 without tag against narration | 99.82 | 99.47 | 99.97 to 99.99 | 99.74 to 99.89 |
| Chapters accepted | 87.2% of prose, 86.9% of all | **70.2% (755 of 1,075), fails L4** | 93.6% | 92.9 to 95.2% |

- **Per-chapter floors of 97%:** the blank-line re-wraps have no chapter below. Real PDFs fail: of 626 accepted chapters 45 entries are below on L1 or L2 and 79 on L3 (17 without tag against narration). The re-wraps without blank lines fail too (13 to 19 of 126 sampled on L3). Gutenberg `.txt` misses them in a few: of 213 accepted chapters, 13 entries are below. Nine are the Project Gutenberg licence at the end of a book (2 of its 61 units differ). The other four are in three chapters: 4 of 51 paragraph ends lost and 11 of 172 units wrong; 3 of 80 ends lost; 6 of 108 units wrong.
- **L5 passes:** of 1,239 EPUB chapters (poems and plays included), 8 count as wrapped as stored and 80 with single newlines; none is accepted. The develop half gives 0 accepted of 14 and 88.
- **L6 passes** by construction: the function is not called.
- **L7:** 0.18% of units cut inside a sentence, limit 1%. One chapter of 596 is at 3.76%, over its 3% limit, so the per-chapter part **fails**.
- **PDFs in the independent check**, with excluded pairs put back (15 held-back books scored, the rule as it is today): L1 99.48, L2 98.54, L3 98.13. All three miss 99.5. **Quote these figures**, not the PDF column above.
- **Two speakers' lines merged:** the first count was 20 in the accepted PDF chapters (67,463 paragraph ends, 198,290 units). The independent check counts 28 caused by a lost paragraph end.
- **With the unusable EPUBs left in**, PDFs score L1 89.96, L2 98.61, L3 92.00 over all 36 pairs; with only the late-found one left in, L1 86.17, L2 98.66, L3 89.56.
- **The develop half agrees.** PDFs L1 99.54, L2 98.98, L3 98.57, 778 of 1,124 accepted (69.2%); `.txt` L1 99.83, L2 99.95, L3 99.83, 93.7% of prose accepted. Shakespeare's plays (one `.txt`) keep 534 of 634 chapters on the long format.

"Prose" for L4 means that at least 60% of a chapter's lines reach 85% of the column, a measure the rule does not use. For PDFs no such filter was applied.

**Changed after the held-back half was scored**, so these are not blind results:

1. *Hyphens.* The first version chose wrongly for 200 of 545 checkable line-end hyphens in held-back PDFs and 127 of 342 on the develop half: most were real hyphens, and it dropped them. The rule above was fitted on the develop half (32 of 342 wrong). Held back it is wrong for 1 of 545, and for 216 of 4,707 in re-wrapped text that does break words (192 before). L1 to L3 do not see this. The right answer for all 545 is to keep the hyphen, so that figure says nothing about dropping one. On two PDF books that do break words, the independent check found a stray hyphen left in 45 of 1,185 decidable cases (3.8%).
2. *Lines with no letter or digit* never join (step 1). This came from reading `scene-breaks.ts`, not from the scores, but it lifts PDFs to L1 99.59, L3 98.68 (99.53 without tag against narration). It lowers the blank-line re-wraps to 99.91 at worst. **The result on record for PDFs is the independent check's, above.**
3. *Acceptance.* The prototype's file had lost the curly quotation marks from one pattern, so its `verse` test refused too much. The product code has the intended pattern. It accepts 780 of 1,075 held-back PDF chapters (72.6%, not 70.2%) and 803 of 1,124 on the develop half (71.4%); L4 still fails. The chapters this lets in are in the #6303 figures, not in the L1 to L3 figures.
4. *A single quotation mark* after a colon or dash (step 7), found by the independent check.
5. *Quotations in `‘…’`* (steps 7 and 9), found by the PR review of #6303. On the held-back PDFs scored for #6303 (651 accepted chapters) it moves L2 from 98.92 to 98.93, the raw figure from 95.77 to 95.79 and L3 from 98.70 to 98.73; L1 stays 99.53 and merged speakers stay 20. `.txt` does not move. Of 3,140 joined chapters in all sources, 4 differ.

### Why PDFs miss, and what would have to change

- **L2 and L3:** nearly all of it is steps 7 and 10. In a PDF without blank lines, a full line that ends a sentence is a wrap about as often as a paragraph end, and the text does not say which. A higher score needs what the page shows and our PDF text drops: the first-line indent, from each line's x position. That is a parser change with a new extractor version, outside this issue.
- **L4:** of the 320 held-back PDF chapters turned away, about half are in three books that print a header or footer on every page. It lands inside a sentence, the sentence cannot be joined around it, and `still-wrapped` turns the chapter away, as it should. Joining would mean dropping those lines from the text that is read out. The largest other block is one book (71 chapters) whose lines have no steady width (`uneven-width`).

### What stays on the long format

Chapters that are not English; verse, plays and lists; chapters with running headers inside sentences; text without a steady line width; chapters with fewer than three certain wraps; every language and engine not in `UNIT_LANGUAGES`; the knob on `full`; a forked prompt; the structure engine off. All of these get today's prompt, byte for byte. That alone was not a safe outcome: until #6303 the structure engine gave about half of the dialogue in such chapters to the narrator.

### Edge cases

- **The fallback of an accepted chapter.** A rejected short reply is redone in the long format. It then reads the joined text, not the stored lines: all of a chapter's parts must agree, and the coverage guard compares with one body. So that one long prompt differs from today's, in whitespace and hyphens only. The same goes for the long call in `shadow`, so `shadow` compares short with long on the same joined text. It cannot show what joining changes against the long format on the stored lines. The PDF run needs its own comparison: the same chapters analysed once with the stored and once with the joined text.
- **Part boundaries move.** `splitBodyIntoChunks` cuts at blank lines only. In a PDF those are page ends, so parts are cut inside sentences today. With the joined text they fall between paragraphs.
- **The knob changes during a chapter.** The joined text stays for the chapter; a later part that resolves to `full` sends a long prompt with it.
- **Stored sentences** hold a space where the book has a line end. `rehydrateUnitsStage2` already collapses whitespace, so this is new only for the hyphens. The book's stored text, its offsets and the parsers do not change, so there is no new extractor version.
- **Others read the stored body too**, where a joined sentence is no longer found word for word:
  - Chapter split (`computeBodySplitIndex`, `workspace/restructure.ts`) looked for the exact text and fell back to counting paragraphs. It now looks without whitespace and hyphens, and takes only a text that occurs once. This also finds a sentence near a paragraph break in a book without broken lines: on 35,124 simulated split points in EPUB chapters the right place goes from 70% to 94% (PR review of #6354), and none got worse.
  - The check that saved sentences belong to the parsed chapters (`hints-proof.ts`) collapses whitespace, so only a sentence with a dropped hyphen is not found. On 1,497 joined `.txt` chapters 99.99% of its 239,344 evidence sentences are found and no chapter falls near its limit.
  - Script review joins the lines the same way (`structureText`, #6303). `attribution-health.ts` reads the body line by line, but only counts.
  - The analysis cache is keyed by chapter, not by text or format, so chapters analysed before keep their sentences until they are analysed again. The manuscript view works on sentence ids and never searches the body.
- **Repeated paragraphs.** A line that comes up three times next to blank lines counts as page furniture, so a wrapped refrain repeated three times is not joined.
- **Single quotation marks.** `‘…’` is followed like double marks. What stays doubtful is a possessive at a word's end (`the boys’ boat`): the parser and the rule both take that `’` for a closing mark, so a break after a later sentence of the same quotation may be kept. The reverse also happens: a dropped letter printed as `‘Tis` opens a quotation that nothing closes, and lines join until the next kept break. That can be past the end of its paragraph, when the paragraph ends in a full line. A quotation in double marks inside `‘…’` is cut off when it opens a line right after a sentence end, a colon or a dash: step 7 takes it for a new speaker, and the outer quotation is split. Straight `'…'` is followed only in a chapter that prints its speech in it (#6321).

### Where it goes in the code

All built (#6303, #6301).

- **`server/src/analyzer/wrapped-lines.ts`** (pure): `hasWrappedLines` (moved from `stage2-output-shape.ts`), `joinWrappedLines(body, conventions): { text: string } | { reason: 'no-evidence' | 'uneven-width' | 'verse' | 'still-wrapped' }`, `breaksAreWraps` and `structureText`. The abbreviations come from the language's conventions.
- **`attributeChapterStage2`** (`server/src/routes/analysis.ts`): when `wrapped` is true, no `'full'` override is set, the language has conventions and the analyzer has `runStage2ChapterUnits`, it resolves the shape once with the same latch. Only for `units` or `shadow`, and only for English, it calls `joinWrappedLines`, see "Which sources are joined". On success one local `chapter` with the joined body and `wrapped = false` hold for the rest of the function: `buildPrompt`, the chunker's `body` and `charBudget`, the structure engine, escalation and `annotateSceneBreaks`. `opts.chapter.body` is not read after that point. On a reason, nothing changes but the log line.
- **Log**, once per chapter: `[analysis:stage2-units] joined wrapped lines ch=<id>`, or the skip line with the reason at its end: `[analysis:stage2-units] skipped: line breaks inside paragraphs ch=<id> (<reason>)`. The reasons are the rule's four and `language`.
- `buildStage2Units`, `renderUnitLines`, `rehydrateUnitsStage2`, `stage2-chunk.ts`, `aligner.ts`, `scene-breaks.ts` and both prompt builders need no change.

### Tests

The base text below is invented; `/` is a line end and the column is about 40. **P1** `The lamp in the harbour office had been / burning since four, and nobody had come / to put it out.` **P2** `Marta set the ledger on the desk and ran / a finger down the column of names until / she found the one she wanted.` **P3** `Outside, the tide had turned, and boats / were knocking softly against the wall of / the quay.` Cases 1 to 12 were run through the prototype and gave the result named here.

`wrapped-lines.test.ts` (cases 1 to 14, built), each case P1 to P3 plus the lines given:

1. joined by blank lines, by single newlines, and by single newlines with each first line indented by four: the same three paragraphs each time;
2. `He looked at the clock over the mantel. / Then he looked at the door again and at / the rain.` with no blank lines: a break after `mantel.` (step 10); with blank lines between paragraphs: joined;
3. `“I waited for you by the harbour steps. / Then I went home, because it was raining / and dark.”`: one paragraph;
4. `He looked at the clock over the mantel. / “Is that the time?” he said.`: two paragraphs;
5. `“You are late,” said Marta, and she shut / the ledger. / “The road was flooded.” / “All of it?”`: three paragraphs;
6. `She had written twice to the office of Mr. / Hallam and had no reply.`: joined;
7. a blank line after `boats` in P3, single newlines elsewhere (a page end): joined;
8. `The harbour master was a well- / known man on that part of the old coast / road.`: `well-known`; `... that Marta saw the har- / bour lights, ...`: `harbour` (the word is in P1); `gar` + soft hyphen `/ den`: `garden`;
9. `* * *` between two paragraphs, and after a full unended line: stays alone;
10. `THE HARBOUR OFFICE 12`, `13` and `14` at three page ends, one inside a sentence: each stays alone and nothing joins across it;
11. `verse`: P1 to P3, then seven unended lines that all start with a capital;
12. `no-evidence`: a body with two certain wraps; `uneven-width`: P1 to P3, then `He took / the lamp / and went / out to / the quay with / it in / his hand.`; `still-wrapped`: a body whose page header cuts a sentence on each of many pages;
13. for every accepted case, text and body are equal once whitespace and hyphens are taken out, and `hasWrappedLines` is false for the result;
14. every PDF fixture in `parsers/__fixtures__`: the outcome per chapter as a snapshot of reasons (the prototype joins every wrapped chapter but one in `folio-header-roman` and the one in `structure-typo-sections`, both `still-wrapped`).

`analysis.stage2-units.test.ts`, built with a wrapped copy of *The Coalfall Commission* instead of the text above (`a chapter with its wrapped lines joined`; every book format through both jobs is in `analysis.stage2-units.jobs.test.ts`, the Markdown block marks in `wrapped-lines.test.ts`):

15. a wrapped chapter runs units: the prompt's `<text>` and the numbered lines hold the joined text, the stored sentences hold no line break, and the skip line is not logged;
16. over several chunks, every chunk and its preceding context come from the joined text, and a cut falls between paragraphs;
17. byte-identical long prompt, against one built from the stored body: each of the four reasons, knob `full`, override `full`, engine `gemini` with a Russian book and with a Japanese book, a forked prompt, structure engine off;
18. a chapter `hasWrappedLines` calls false: `joinWrappedLines` is not called;
19. a rejected short reply falls back to a long prompt with the joined text, and passes the coverage guard;
20. `shadow`: both calls read the joined text;
21. a quotation wrapped over two lines keeps its speaker through the structure engine, and `sceneBreakBefore` is still set after `* * *`.

### Open choices

1. **PDFs: decided 2026-12-27.** The short format is used for them and for every other format, on the text alone ("Which sources are joined"). Keeping each line's x position in the PDF parser, which would raise L2 and L3, is not part of this design. The serious error, a lost paragraph end that merges two speakers, happened 28 times in 67,463 paragraph ends.
2. **Running headers and footers.** Dropping them from the text that is read would let most of those PDF chapters in and stop them being read aloud, but it removes printed text. Not part of this design.

## Revision 2026-12-24: the reply carries the unit number

> Status: approved by the owner on 2026-12-24 and built in tasks 14 to 18, with the default then `full` (changed the same day, see "Decision 2026-12-24: on by default"). It replaces the "no id" half of decision T1 and rule U1, and adds to U2 and U5; everything else in this plan stands. Where this section and an older one disagree, this section wins. It was revised the same day after an independent review, which showed that the go bars could pass a book with one character voiced as another, and again after its second pass.

### Why

The first on-box run of the built shape (2026-12-23/24, build `0fc681f8`) failed. Each sample was stopped at 15 calls, because a row can hold at most 5 rejects in 100:

| Figure (aggregation script) | Bar | Local, `qwen38-cw-iq3-80k` | Gemini `json` | Gemini `schema` |
|---|---|---|---|---|
| Reject rate | ≤ 5% | 66.7% | 46.7% | 66.7% |
| Disagreement, units vs control | control + 0.5 points | 0.96% vs 0.00% | 6.85% vs 5.12% | 4.61% vs 0.26% |
| Shift runs in accepted replies | 0 | 0 | 0 | 0 |
| Output-token ratio | ≤ 40% | 92.3% | 75.8% | 93.7% |

Gemini ran `gemini-3.5-flash-lite` at reasoning `minimal`, its lowest level; no reasoning tokens were reported.

Three separate faults:

1. **The model loses count.** 20 of the 27 rejects were a wrong entry count. The model is shown numbered lines and told to return no number, so it has to keep count itself over 25 to 201 lines.
2. **The echo rejects good replies.** 5 more rejects were `echo-mismatch`. Once the count is fixed, it is the only reject left, and nearly all of the mismatches are harmless (`it` for `it's`, or the unit's own `[excited]` tag).
3. **One character can take all of another's lines.** In chapter 6 of the second book, all twelve of the protagonist's lines went to a minor character listed above her in the roster, in every local reply. The structure engine repairs only one of the twelve. Bar 2 does not reliably catch this: it passed two of three prototype passes with the swap present.

Gemini has a fourth: 67 speaker ids that are not in the roster, in 5 of its 30 replies, mostly ids with the surname dropped. Two of those replies were accepted, and `compact` would voice such lines as narrator without a word. The local model wrote one in the 7,484 entries of the two echo-and-sorted versions below.

### What was tried

All on the RTX 5070 Ti, with the same local model and the same 15 saved prompts (1,871 units, 965 of them speech), judged by the server's own functions. "Gap" is the disagreement with fullA minus fullB's own disagreement with fullA; the bar allows 0.5 points. "Accepted" uses R2.

| Reply shape | Every unit answered once | Accepted | Gap | Chapter 6 swap | Shift runs | Tokens vs fullA |
|---|---|---|---|---|---|---|
| Built: `[w, who]` | no: 20 of 27 rejects in all runs | 5 of 15 | 0.96 (accepted only) | yes | 0 | 13.3% before fallbacks |
| `[n, w, who]`, 3 passes | 45 of 45 | 45 of 45 | 0.61, 0.44, 0.47 | yes, every pass | 0 | 18.8% |
| `[n, who]`, roster sorted, strict schema, 2 passes | 30 of 30 | 30 of 30 | 0.22, 0.22 | no | **1 in each pass** | 14.6% |
| `[n, w, who]`, roster sorted by full names, strict schema, 2 passes | 30 of 30 | 30 of 30 | 0.27, 0.18 | no | 0 | 18.8%, 18.9% |
| **`[n, w, who]`, roster sorted by the server's name index, the server's own schema and system prompt (proposed)**, 2 passes | 30 of 30 | 30 of 30 | 0.24, **0.52** | no | 0 | 18.9%, 18.9% |

- **The sorted roster fixed the swap on this prompt.** "Sorted" means ordered by how often the call's own text names each character. Changing one thing at a time on chapter 6, twice each: moving her above him fixed all twelve lines both times; giving her an id with different first letters changed nothing. Why the model does this is not known, and the same order caused no swap in the book's other 11 calls.
- **The echo stays, although it looks redundant.** Dropping it saves a fifth of the output and also fixed the swap. But in one Coalfall section the speakers of three consecutive units then moved by one line, under correct numbers, in every no-echo pass, and EV-RUN did not see it. No pass that echoes the first word did that.
- **The loose schema is enough with the echo.** Without the echo, one reply in 15 wrote its extras as a bare string. With it, no entry was malformed in any pass, so the schema only gains an integer.
- **R2 is needed.** By today's echo rule each pass of the proposed shape has 14 of 15 accepted, and the full-name version 13 and 14. Of the proposed shape's 48 mismatched echoes, 44 were the two harmless forms.
- **The 0.52 is a duplicate in the cast, not a wrong person.** In pass 2 five chapter 6 lines went to `mr-bliss` where fullA has `bliss`: one man, listed twice in the roster. fullA and fullB split the same way, which is most of the control's 0.48. Bar 2 cannot tell this from a real error, so a full sample can miss it for this reason alone.

**Which format is right where they differ?** On speech units the proposed shape and fullA differ on 12 and 16 of 965. Read against the text: pass 1, units right 6, full text right 5, unclear 1; pass 2, units right 5, full text right 5, unclear 1, and the 5 duplicate-roster lines. So on this sample the two formats make about the same number of mistakes, in different places. Claude read these, knowing which answer was which. The independent reviewer read the full-name version's 25 differing units separately and reached the same counts there (11 units right, 12 full text right, 2 unclear).

On the five chapters that fit in one call (541 units), after the structure engine nothing differs from fullA in pass 1, and only the 5 duplicate-roster lines in pass 2. The first prototype left 14.

**What it is worth.** On seven chapters (75,000 characters) of one book, today's shape takes about 2,145 s: cast detection 235 s, stage 2 1,776 s, escalation 134 s (added up from the phases of a shadow run). With the proposed shape stage 2 takes about 372 s, so the same work is about 740 s, close to three times faster. A fallback adds its chunk's full-text time back.

**Noticed, not part of this revision:** escalation took 134 s of that run and accepted none of its 34 windows. At 740 s it would be almost a fifth of the time. Why it accepts nothing on the local model is not known.

**Limits of this evidence.** One local model, two English books, 15 distinct prompts. The passes repeat the same prompts, so they are close to one sample: zero rejects in 15 only shows the true rate is below about 18%. The sorted roster was found on chapter 6, so its effect there is not independent evidence. The last two passes used the server's name index, system prompt and schema (with the integer added), but not its runner. Nothing here was sent to Gemini or llama-swap.

### Decisions for the owner

- **R1. Each tuple starts with its unit's number:** `[n, w, who]` or `[n, w, who, extras]`. This reverses T1's "no id".
- **R2. The echo accepts two harmless forms:** the unit's first word cut at its apostrophe (`it` for `it's`), and the unit's own leading parser tag (`[excited]`).
- **R3. The units prompt lists the roster by how often this call's text names each character.** `narrator` stays first, and ties keep today's order. The full-text prompt does not change.
- **R4. A reply with several speaker ids outside the roster is rejected.** Up to the echo limit (`max(1, floor(0.05 × N))`) they pass and are handled as they are in full text today, and the count is recorded. Rejecting on the first one would throw away a whole good reply for a single odd line, which the sample did contain.
- **R5. The four go bars stay as they are, and a fifth is added: no lost speaker.** See "Bar 5". If bar 2 misses only because one person is in the roster twice, the row is still a miss, and the owner decides what follows.
- **R6. A reply is still accepted whole or discarded whole.** No repair of a partial reply: no unit was missing in any numbered reply, so there is nothing yet to repair.

### Design

**Reply shape.** `{"u":[[1,"CHAPTER","narrator"],[4,"Rocks","marcus",{"e":"excited"}]]}`. `n` is a JSON integer; a string `"4"` fails validation and takes the runner's existing retry.

**Schema sent to the engine.** Today's loose form with an integer added: arrays of three or four items, each an integer, a string or an extras object. No adapter changes. Positions are checked by the strict validation schema, as today.

**U1, replaced.** The set of `n` must be exactly 1..N, each once. Entries are then ordered by `n`. Otherwise the reply is rejected `unit-numbers`; the detail lists the missing, repeated and out-of-range numbers, at most five of each. As before, `evRun` and `echo` are null when U1 fails.

**U2, widened.** After the blank check, count the units whose `who` or `split.who` is not a roster id, compared exactly. More than `echoStrayLimit(N)` rejects the reply `unknown-speaker` with the first unit and id.

**A shortened name is read first (#6489).** Before the echo, shift and unknown checks, each `who` and `split.who` that is not a roster id (`harriet` for `harriet-smith`) is replaced by the one member of the call's roster it names (`resolveReplySpeakers`; words as `unicodeKebab` splits them; since #6593 also across the Cyrillic and Latin alphabets, see "Revision 2026-12-30: names in the other alphabet"). The resolved id is what the sentences hold, what the tag evidence is compared with (EV-RUN) and what `shadow` compares, where the two long replies are resolved the same way, for the comparison only. A wrong person is worse than an unknown one, because an unknown one is counted and a wrong one is not, so a doubtful form matches whole or not at all.

- An exact id stands.
- A member is named by a **whole** id, name or alias (a leading article aside: `waiter` for `The Waiter`), or by **part** of a personal name of theirs: all the words in one form, at least one of which is not a title, relation or role.
- A form is no personal name, so it matches whole only, when it says whose somebody is (`Sam Brace's Wife`, `James' wife`, `Friend of Harriet`), starts with an article, or ends in a relation, role or title (`Mr Collins Father`). For a member written in Cyrillic, a Russian role or title at the end counts only behind another listed word or an adjective (`Военный врач`), so `Иван Князь` is named by `иван`; a Russian relation at the end always counts (`Петров-сын`). A middle initial S is not a possessive.
- The one name behind a title needs a title: `weston` is not `Mr. Weston`, while `mr-weston` is.
- The word lists cover English words, some French, German, Italian and Spanish titles, and, for members written in Cyrillic, Russian titles, ranks, relations, roles and words for a person. A word outside the lists still names the one member whose name holds it, though another person may be meant.
- German, French and Spanish keep that older behaviour for ranks, relations and roles (`hauptmann`, `mutter`, `capitaine`): lists for them were tried in #6593 and refused real names (`Der König`, `Le Capitaine`, `Nina Weber`, `Franz König`).
- Another member who has all the words in any form makes them ambiguous, though that form could not match: `anne` with Anne of Cleves and Anne Boleyn in the cast, or `sam` with Sam Brace and Sam Brace's Wife, stays unknown. Nobody (after the second reading of #6593), or more than one member: unchanged, and counted unknown.
- The narrator is reached through its name or an alias, not its id. `narrator`, `unknown-male` and `unknown-female` are never read as someone else.

This reads a model reply against its own prompt's roster, before anything is saved. It is not a matcher for stored cast ids (`buildCastResolver`). The long format still gives an unknown id to the narrator.

**Known limit: a title the cast does not list is trusted.** With George Knightley and Mr. John Knightley in the cast, `mr-knightley` is read as John, the only one whose name holds both words.

Replayed offline on the saved replies of the format test (#6180): of 13 replies rejected `unknown-speaker`, 8 are now accepted, 1 fails `split-not-found`, and 4 still name people who are not in the cast. **7 of the 8 accepted are Gemini replies, where the short format is off**; on the local model it is 1 of 2 rejected replies. 190 names in 11 replies change (178 of them Gemini's); the 141 with a label are all right.

Every shortened form of every cast member of that test's 23 English rosters (3,050 forms) was also tried. With the member in the cast, 815 read as that member, 2,235 stay unknown and none reads as someone else. With the member **removed** from the cast, 141 forms read as someone else, mostly a family or given name that the one member left really has (`weston`, `emily`). The rule cannot tell those apart; the other languages' rosters show the same (266 of 1,780, nearly all family names).

**U5, widened.** `classifyEchoes` returns `own` when any of these holds, tested before `neighbour`:
1. the normalised echo equals the unit's normalised first word (today's rule);
2. that first word holds an apostrophe, and the echo equals the non-empty part before the first one (since #6648 these forms also make an echo a `neighbour` of the line before or after, so `It` next to `It's` counts toward `shifted`);
3. the echo holds no word once tags are cut, and its first tag from `AUDIO_TAGS` (`server/src/parsers/audio-tags.ts`) is the tag the unit's own text opens with, quote marks and spaces before it ignored.

The limit, the two-consecutive-neighbours rule and EV-RUN are unchanged. `length-mismatch` is no longer written, but the aggregation script still counts it, so old records stay readable.

**Roster order.** *Superseded on 2026-12-26 (see that revision): both units prompts keep the cast order.* Build `buildNameIndex(roster, conventions)` (`server/src/analyzer/dialogue-structure/name-matcher.ts`) and count, for each character, the words of the call's own text whose stem it maps to that id. Sort by that count, highest first; stable; `narrator` first. Counting only full names put characters the text calls by one name at the bottom.

**Bar 5, no lost speaker.** For each accepted `shadow` reply: take every non-narrator id that fullA and fullB **both** give to the same three or more units. If the units reply gives that id fewer than half of those units, record it in `lostSpeakers`. A person reads each case in the text, with the two answers in random order and not labelled. The row fails if in any of them the units reply gives the lines to the wrong person; another roster entry for the same person is not a failure, and is noted. The reading is needed because full text can be the wrong side: in chapter 11 of the sample both full-text replies gave three lines of a car scene to the protagonist's mother, who is not in it.

**Unchanged:** the gate, knob, default, fallback, handoff keys, splits, chunk budget, coverage guard, structure engine and stored sentences. `countStreamedSentences` counts opening brackets, so it needs a test but no code change.

### New limits

- **Silent: a right number with a neighbour's speaker**, where the echo still matches. The number proves every line was answered, not that the answer belongs to it. Two lines swapped with each other is the likeliest form; SH-RUN and bar 5 are too coarse to see that.
- **Silent: one character swapped for another** through a whole call. R3 removed the one case seen on this sample, and nothing checks for it at run time; bar 5 measures it on the box, which has not been done for the numbered shape although it is already the default. Two run-time checks were tried on the saved replies: one missed the swap, the other also flagged five good calls.
- **Silent: R2 hides a little more.** If a line starts `It's` and its neighbour starts `It`, an echo of `it` now reads as `own`. This happened in 5 of the 136 echoes R2 accepted in the first three passes. EV-RUN still applies.
- **Bar 5 is coarse.** It cannot see a part of one or two lines, a loss of up to half of a character's lines, narrator lines given to a character, or two lines swapped with each other. Bar 2 bounds those only as a share of the text.

### Re-measurement (replaces the order in "Rollout" step 2; every other rule there still applies)

1. Schema probe with the server's own grammar and prompt, on Ollama and on the OpenAI-compatible endpoint.
2. **Reject screen:** a `compact` run over 100 units calls. At about 30 s a call that is 50 minutes, and roughly as long again for cast detection and escalation, plus fallbacks. More than 5 rejects in the first 100 stops the row there. Tabulate the `aligned=` figure the server logs per chapter: below 80% the structure engine corrects nothing.
3. **Local `shadow` sample** to 100 calls and 200,000 characters, about 10 hours. It is not stopped early on rejects, because it is the only source for bars 2, 3 and 5. It stops early only when bar 3 or bar 5 has failed.
4. Endpoint and `compact` legs. The three gate legs passed on 2026-12-23/24 and are rerun only if the gate code changes.
5. **Read the speech units that differ** between units and fullA after the run: up to 50, picked by script, with the two answers shown in random order. This is the only check of which format is right. It does not decide the row; the result goes to the owner.
6. Gemini (row E125, discharged 2026-12-29 by owner decision, removed from the register) only after every local bar holds. E125 is settled by the #6180 test, which forces the shape; the app uses it on Gemini again since 2026-12-29, for English, German, Spanish and French. Numbering does not explain its bar 2 miss (1.7 and 4.4 points over the control), so it may well fail again.
7. Superseded on 2026-12-24: the default is `compact` already (see "Decision 2026-12-24: on by default"), and on Gemini it applies to English, German, Spanish and French ("Decision 2026-12-29").

## History

- **2026-12-04:** the owner chose shape B-trim (the model keeps segmenting and returns the first few words of each sentence; the server cuts the text from the body). Decisions recorded on #2366.
- **PR A (tasks 1 and 2) shipped B-trim as an offline instrument:** `rehydrateCompactStage2` and `stage2CompactSchema` in `server/src/analyzer/stage2-compact.ts` and `server/src/handoff/schemas.ts`, and the replay CLI `server/scripts/stage2-compact-replay.ts` (`server/src/analyzer/stage2-compact-replay.ts`, run notes in `docs/testing/2366-stage2-compact-replay.md`). No product path reaches them.
- **2026-12-11, the replay gate failed:** on 121 saved real Gemini replies (two English books, one Russian), 52.1% of calls would have been rejected. The best matcher that stayed safe still rejected 29.8%, and the floor for any matcher was about 10%. Most rejects were the model *copying text* wrong (moved, merged, paraphrased or dropped), which no matcher fixes. The data and reports are outside the repo (`C:\Claude\2366-replay-data\`) because they hold copyrighted text.
- **2026-12-11, the owner chose option 1:** numbered units where the language has a quote-rules table, full text elsewhere. The design doc above records it.

The B-trim design detail (rules V1 to V8, the boundary rule, the lenient rebuild, the replay gate) lives in git history (this file before 2026-12-11) and in `stage2-compact.ts`. It is not repeated here.

## Benefit / Rationale

- **User:** a local analysis of an English book spends roughly a third of today's stage-2 generation. Every spoken word is the parsed manuscript's own text: the model can no longer paraphrase, drop a dash or lose a line in what gets read aloud.
- **Technical:** about 22% of today's stage-2 output tokens remain (0.20 to 0.24 of a minified full-text reply across three tokenizers, 0.25 to 0.29 with 5% fallbacks; `tokcal-report.md`, kept outside the repo; B-trim left 41% of characters). Prompt cost rises by about 400 to 500 tokens per call for the line numbers. On Gemini the same cut is billed output tokens, and the reply recites no book text except each unit's first word and a split anchor.
- **Architectural:** the text a book is rendered from stops depending on a model copying it. The completeness question becomes "did exactly N well-formed entries come back, each echoing its own unit", which a truncated reply cannot pass.

## Decisions

Recorded on [#2366](https://github.com/dudarenok-maker/Castwright/issues/2366).

**Owner, 2026-12-11 (replaces plan 298 decision 1):**

1. **Shape: server-numbered units where the language has a quote-rules table** (`server/src/analyzer/dialogue-structure/lang/index.ts:10`); today's full-text shape everywhere else.

**7. Drift echo (owner, 2026-12-11):** each unit entry echoes its first word (`w`), checked by U5, so a shift is caught without relying on tag evidence. EV-RUN stays as a second check. See "Owner decision: drift echo (U5)".

**Owner, 2026-12-04, carried over unchanged:**

2. **The units path voices every word of the chapter body.** Units tile the body, so nothing the model would have dropped is lost on an accepted reply.
3. **A forked attribution prompt: units are skipped for the run.** While `prompt.sentenceAttribution` is forked, the run uses the full-text shape and logs one line.
4. **Default: `compact`** (owner, 2026-12-24, ahead of the on-box re-run). The 2026-12-04 decision was to stay `full` until the on-box rows passed, with a separate flip PR.
5. **`confidence` is sent only when below 0.75.** Absent means 0.9.
6. **Parser tags are dropped from stored text and mapped to `emotion`** by `server/src/handoff/emotion-from-tags.ts` (`extractInlineEmotion`, `:44`): `[shouting]`→`angry`, `[whispers]`→`whisper`, `[excited]`→`excited`; the other tags are removed and set nothing.

**Settled in the design without an owner choice** (the owner may overrule any):

- **A language is switched on only from its own measurement.** `UNIT_LANGUAGES` is a constant in code, one language list per analyzer engine (#6180); the lists are in "Decision 2026-12-29". A table existing does not show its splitter is good enough. zh and ja have their own sentence splitter and two-character echo (plan 308). Each further language or engine joins by a later PR that cites its measurement.
- **Russian had its own comparison** of the two formats. When this was settled, the parser caught only 40% of Russian quote/tag seams; on the one Russian book, 2.8% of units held two speakers and 1.0% of words would be mis-voiced. The parser was fixed (plan [318](318-russian-dash-seams.md), #6593) and the comparison run on 2026-12-30, which put `ru` on the `local` list ([plan 308](308-stage2-format-matrix.md#russian-on-the-local-model-2026-12-30-6593)). The unit figures (units with two speakers, words mis-voiced) have not been measured again.
- **No per-language knob.** `UNIT_LANGUAGES` plus the one output-shape knob are the only gates, so the settings surface stays one row.
- **Glyph ownership is positional** (revised after review: an open/close classification cannot tell a straight `"` apart, and Coalfall uses straight quotes): a glyph outside every span that touches a speech span's start joins that span's first unit, one that touches its end joins its last unit; any other word-free piece follows the precedence in "Units" (own span first, then previous unit, else next). This keeps `“Leave it,”` whole.
- **Units need the structure engine on** (`analyzer.structure.enabled`). With it off, `applyNarratorDefault` (`server/src/analyzer/narrator-default.ts:94`, called at `server/src/routes/analysis.ts:3918`) demotes every sentence `isSpokenLine` (`narrator-default.ts:50`) does not see as spoken, and the interior sentences of a multi-sentence quote, which units always cut apart, carry no opening mark. The gate therefore skips units when the engine is off.
- **Shift acceptance is EV-RUN** (replaces the whole-call U4; see "The shift check"). Calibrated offline on 109 English calls: 0 false rejects. The shadow's independent measure is SH-RUN.
- **N1, a same-run control.** In `shadow` the seam makes a second full-text call (fullB) for the same span under its own key `f2-ch{n}[-c{seq}]`, and the record stores fullB-vs-fullA beside units-vs-fullA. Reason: the units and full calls share roster and body by construction, while two re-analyse runs do not (finding 12), so a cross-run control measured roster drift as well as model noise. Shadow mode only. The two-run control protocol is dropped; every measured run is made on a copy of the book.
- **N2, word-free pieces.** A paragraph with no word character yields no unit; inside a worded paragraph, a word-free piece joins the previous unit, else the next, after two earlier rules: a piece stays in its own span when that span has a unit, and a glyph touching a speech span stays with that span (invariant 6 needs it), direct adjacency first (E5). Every unit holds a word, so `w` is never empty. Reason: one rule, and the echo always has a word to copy.
- **N3, echo normalisation.** The echo is normalised exactly as the unit's first word (tags cut, first `WORD_TOKEN_RE` token, case-folded, `’`→`'`); the stray limit is `max(1, floor(0.05 × N))`. Reason: a model that copies `"Leave` or `[excited] Run` copied the right word; a short call must tolerate one typo.
- **N4, tokens.** Each usage report carries kind, model and reasoning level. The token bar is computed with reasoning **off** (the run sheet sets it off for both rows); with-reasoning figures are reported, not gated. 0.40 is pooled over all units-attempted calls, fallbacks and rejects included, so it leaves room for the 5% reject cap. Reason: reasoning tokens vary with the model's thinking, not with the output shape.
- **N5, classifying SH-RUN flags.** A flag on an accepted reply is a **shift** when the run crosses a narration or tag unit or contains a neighbour echo, else a **speech-only disagreement** (counted, not gated). SH-RUN's false-flag rate is measured on fullB-vs-fullA. Reason: a run of speech units can disagree because full text attributes a conversation differently, which is not drift.
- **N6, minimum sample.** A row passes only with at least 100 units-attempted calls and 200,000 compared characters; below that it is "insufficient". Reason: below that, a 0.5-point margin and a zero-count bar are noise.
- **N7, interfaces.** `onUsage` receives `{ usage, kind, model, reasoningLevel }`; `ShadowRecord` is exported as a type and a zod schema, with `unitCount`, written in a `finally`; the aggregation script has its own record reader. Reason: the record is the measurement's only input, so its shape is pinned.
- **N8, scene breaks.** Task 9 tests an interior `* * *`. Reason: a word-free paragraph yields no unit, and its scene-break flag must still land on the next sentence.
- **N9, run walks.** EV-RUN and SH-RUN walk to the end for both offsets; `shifted = longest >= runLength`; a tie reports +1 ("+1" means entry k holds unit k−1's answer). `evRun`, `echo` and `shRun` are null only when no reply parsed or U1 failed. Reason: a recorded longest run is comparable across calls only if the walk never stops early.
- **N10, one structure-engine read.** `analyzer.structure.enabled` is read once per `attributeChapterStage2` call and that value drives both the gate and the engine branch. Reason: two reads can disagree if the knob changes mid-call, giving units with the engine off.
- **N11, run proof.** `checkRunCalls --chapters` passes when each measured chapter has at least one fresh stage-2 inbox file, and in shadow at least one `stagec2` and one `f2` file per stage-2 file; it runs on the live directory before copying. A `stage1_shrink_refused` event means the run failed. Reason: a run that silently reused the cache, or stopped at stage 1, must not produce figures.
- **N12, citations** re-verified, and the calibration's curly-closer splitter noted. Reason: accuracy.
- **E1, fullB's key.** fullB reaches `f2-ch{n}[-c{seq}]` through `StageCall.stage2Control?: true`, read by `TransportAnalyzer.runStage2Chapter`. Reason: the `Analyzer` interface stays unchanged, as `stage2CallSeq` did.
- **E2, no import cycle.** `TransportUsage` moves to a leaf module that `transport.ts` re-exports; `types.ts` imports the leaf. Reason: `transport.ts:7` imports `StageCall` from `types.ts`.
- **E3, every shift run.** The walk returns every run of at least the run length; each SH-RUN run is classed; bar 3 counts every `shift` run. Reason: a short real shift must not hide behind a longer speech-only run.
- **E4, token pool exclusions.** A call that threw before returning a transport result leaves the pool and is listed; more than 5% excluded, or a null ratio, makes the row `insufficient`. Reason: a thrown call has no usage, and a silent gap must not pass.
- **E5, word-free precedence.** Own span, then unit-less span as one piece, then direct over bridged adjacency, then previous-else-next. Reason: one deterministic order, and quotes stay with the speech they touch.
- **E6, neighbour echoes count against the limit** (coordinator's decision, tightening the owner's U5). Neighbour and stray echoes together may not exceed `max(1, floor(0.05 × N))`; the two-consecutive-neighbour rule stays. Reason: scattered neighbour echoes are what a shift with frequent same-word units looks like.
- **E7, one record set for bar 2.** A record whose fullB threw, or that is over 10% unlocated on either side, is left out of both pools; the walk skips an index undefined on either side. Reason: two pools over different records do not compare.
- **T1, positional tuples, no id** (the "no id" half was replaced by R1 in "Revision 2026-12-24", which the owner approved) (coordinator's decision, 2026-12-11, on `tokcal-report.md`). The `{id, w, who}` object shape measured 0.445 of a minified full-text reply across three tokenizers and fails the 0.40 bar; short keys gain nothing; positional tuples measured 0.20 to 0.24 (0.25 to 0.29 with 5% fallbacks). Speaker ids stay strings, not roster numbers: a wrong digit would silently change the speaker and the echo cannot catch it, while an unknown string id keeps today's demotion. U1 becomes a length and well-formedness check; a drop balanced by an extra entry is U5's to catch. The loose grammar schema is sent because the draft-07 tuple does not survive the Gemini adapter. Reason: the speed goal is unreachable in the object shape.
- **N13, residuals and shape dependencies.** U5's short-run pass rates are stated, and the byte mark and ETA projector are listed as shape dependencies; the shadow units call forwards nothing to the byte mark. Reason: the units reply is about a fifth the size, so it would skew a byte-based projection.
- **The calibrated B-trim matcher stack is not ported.** It only paid off for B-trim; under units the only text matching left is the split anchor inside one unit, and a uniqueness check covers it (U3). This deviates from the owner's earlier "fold in the safe matcher improvements", for that reason.

**Settled in this plan, carried from the 2026-12-04 plan with their reasons:**

- **The seam makes no units retry of its own before the fallback.** The stage runner already retries once on a reply that fails schema validation (`server/src/analyzer/runner/stage-runner.ts:105-106`). A reply that parses but fails a rebuild rule is not retried.
- **A new optional `Analyzer` method, not a flag on `StageCall`.** The return type differs.
- **The units call gets its own handoff key** (`c2-ch{n}[-c{seq}]`). `writeInbox` deletes the previous outbox file under the same key (`server/src/handoff/protocol.ts:109-112`), so a fallback or shadow full-text call under the units key would delete the reply that explains the fallback.
- **The units skill is read from disk and is not a forkable prompt knob**, like `non_story_classification` (`server/src/analyzer/runner/prompt.ts:37-39`).

### Left to the implementer (the design leaves these open)

The exact abbreviation list (seed below), how `splitUnitSentences` handles zh/ja (for zh and ja it splits after `。！？…`, plan 308; the `local` list has both since 2026-12-29), and prompt wording inside the rewritten skill sections. The shift check's rule and run length are no longer left open: they are set from the calibration.

## Findings from reading the code

Re-verified against `main` on 2026-12-11.

1. **There is no server sentence list before the call today.** The stage-2 prompt carries the raw body (`server/src/routes/analysis.ts:3497` whole chapter, `:3584` section). The skill tells the model to split the chapter into sentences (`skills/audiobook-sentence-attribution.md:9`) and to split a quote from its tag (`:134-177`). Shape D moves segmentation to the server.
2. **The envelope is most of the output.** Against the measured call's two numbers, the chapter text is at most 36 to 53% of the output; the rest is the per-sentence JSON envelope. Units drop both the text and most of the envelope (`["w","x"]`).
3. **Nothing keys on the model's `id` today.** The chunk path renumbers ids (`server/src/analyzer/stage2-chunk.ts:483`) and alignment keys on text. Under units the reply's position *is* the key, which is why U1, U4 and U5 exist.
4. **Healthy chapters lose words today.** The coverage floor is 0.6 because healthy chapters measured 0.65 to 1.0 (`server/src/analyzer/stage2-coverage.ts:41`). Units tile the body, so an accepted reply loses none (decision 2).
5. **The body carries parser delivery tags.** Every parser runs `tagHesitantDialog(tagExcitedDialog(tagShoutingDialog(...)))` (`server/src/parsers/text.ts:301`, `:370`; `epub.ts:173`, `:326`; `mobi.ts:177`; re-verified 2026-12-11); emphasis becomes `[emphatic] word` (`server/src/parsers/audio-tags.ts:165-217`). The skill tells the model to drop them from `text` (`skills/audiobook-sentence-attribution.md:120-123`); the analysis cache strips them at persist (`seedEmotionsFromTags`, `server/src/store/analysis-cache.ts:50-58`, called from `buildCachePayload` `:326`). The units rebuild cuts them with the same `cutTags` + `extractInlineEmotion` sequence `rehydrateCompactStage2` uses (`stage2-compact.ts:234-237`).
6. **The parser leaves quote glyphs and a leading dash outside every span** (`server/src/analyzer/dialogue-structure/parser.ts:81-89`), and gaps between quote runs become `narration` or `tag` spans (`:717-754`). So spans plus the glyph rule tile every non-whitespace character of a non-empty line. Its default `recoverMidParagraphTurns` pre-pass is length-preserving (`:91-96`, `:105-107`), so span offsets are raw body offsets.
7. **Tag-name evidence is on speech spans only**, `speaker: { characterId, source: 'tag-name', strength?: 'weak' }` (`types.ts:8-11`, set at `parser.ts:57-59`). Absent `strength` is strong.
8. **The streamed sentence counter cannot simply also count `"id":`.** It counts `"characterId":` (`server/src/analyzer/sentence-progress.ts:22-25`), and a full-text reply carries `"id":` too, one key earlier per sentence; the existing test at `sentence-progress.test.ts:22-25` pins that a buffer with two `"id":` and one `"characterId":` counts 1. See task 7. The same file holds a third inline copy of the sentence regex (`countSentencesHeuristic`, `sentence-progress.ts:13`).
9. **Book language is always set at the stage-2 seam.** Both jobs resolve it or end with `language_unset` (`analysis.ts:6197-6200`, `:10078-10081`), and pass it on the stage-2 `StageCall` (`:8062`, `:10774`).
10. **`locateSentenceRanges` is an exact search over the raw body** (`server/src/analyzer/dialogue-structure/aligner.ts:658-676`): it normalises the body but keeps parser tags, while a full-text reply's sentences have them dropped. A tagged sentence (Coalfall's `[excited]` line) therefore locates as `null`. Every comparison in this plan locates on a tag-cut copy of the body with an offset map back to raw offsets; `buildHaystack` already builds one (`server/src/analyzer/stage2-compact.ts:60-76`).
11. **The Ollama transport reports no `usage`.** Its three returns (`server/src/analyzer/transports/ollama-transport.ts:526`, `:538`, `:621`) carry none; `eval_count` / `prompt_eval_count` reach only the eval-timing sink (`:449-480`). Gemini reports `candidatesTokenCount` as `outputTokens` and thoughts separately as `reasoningTokens` (`gemini-transport.ts:479-490`); the OpenAI transport reports `completion_tokens`, which includes reasoning (`openai-transport.ts:476-482`, `include_usage` at `:309`). `TransportUsage` is `server/src/analyzer/runner/transport.ts:94-98`. A reported `reasoningTokens` is reasoning evidence (`server/src/analyzer/runner/finish.ts:14-16`), so the Ollama `usage` must not set it.
12. **Re-analysing chapters re-runs their cast detection.** `POST /api/manuscripts/:id/analysis/chapters` (`analysis.ts:9529`, mounted at `server/src/app.ts:302`) runs Phase 0a stage-1 cast detection again for every targeted chapter (`analysis.ts:10316-10405`) and rebuilds the roster from that (`:10491-10520`) before stage 2. Only `cache.stage1` existing beforehand is required (`:10226`). So two runs can hand stage 2 a different roster; identical inputs must be proven, not assumed (see "Rollout"). `POST /:id/analysis` with `fresh: true` (`:5569`, cache cleared at `:6357`) redoes stage 1 for the whole book and is never used for a measured run.
13. **Speaker ids are compared exactly downstream.** `reconcileSentenceCharacterIds` keeps an id only on `validIds.has(s.characterId)` (`analysis.ts:2915`) and the cross-examiner's tag-name rule is `modelId === x` (`server/src/analyzer/dialogue-structure/cross-examine.ts:129`). A case-drifted id is demoted to narrator downstream, as for a full-text reply.

## Every job `text` does today

"Seam" is where a stage-2 reply becomes `SentenceOutput[]`: the `callForBody` closure in `attributeChapterStage2` (`server/src/routes/analysis.ts:3760-3790`). Both analysis jobs reach it: the main job at `analysis.ts:8173` and the subset (Re-analyse) job at `:10760`, each through `attributeChapterStage2WithEval` (`:4042`).

| # | Job | Consumer | At the seam, or after it |
|---|---|---|---|
| J1 | **Segmentation** (sentence and quote/tag split) | `skills/audiobook-sentence-attribution.md:9`, `:134-177`; no server split today | at |
| J2 | **The words that are spoken** | `buildSentenceGroups`, `server/src/tts/synthesise-chapter.ts:933`, `:946` | after |
| J3 | **Coverage ratio and ending check** | `validateStage2Coverage`, `server/src/analyzer/stage2-coverage.ts:332`, `:355`, `:373-378` | at |
| J4 | **Duplicated-block check** | `findDuplicatedBlock`, `stage2-coverage.ts:267`, `:381` | at |
| J5 | **Dialogue collapse and markers-lost** (read the leading marker off `text`) | `classifyDialogueLine` `:194`, `narratedSpeechShare` `:209`, `markersLost` `:467` | at |
| J6 | **Grounding** (#5145: a take whose text is not the chapter's own) | `measureTakeGrounding`, `stage2-coverage.ts:308`; thrown at `analysis.ts:3817-3822` | at |
| J7 | **Alignment key** for the structure engine | `alignSentences`, `server/src/analyzer/dialogue-structure/aligner.ts:570`, called at `analysis.ts:3649` | after |
| J8 | **Narrator default** | `isSpokenLine` / `applyNarratorDefault`, `server/src/analyzer/narrator-default.ts:50`, `:94`; called at `analysis.ts:3918` | after |
| J9 | **Scene-break flags** | `annotateSceneBreaks`, `server/src/analyzer/scene-breaks.ts:45`; called at `analysis.ts:3927` | after |
| J10 | **Tagged-line recovery** | `recoverTaggedNarratorLines`, `server/src/analyzer/recover-tagged-lines.ts:120` | after |
| J11 | **Attribution-health metric** | `server/src/store/attribution-health.ts:173` (`alignSentences`) | after |
| J12 | **Stored and public shape**: `text` is required | `sentenceSchema`, `server/src/handoff/schemas.ts:130-189`; `openapi.yaml` `Sentence` | after |
| J13 | **Later passes and the eval harness** read stored text | emotion pass schema `schemas.ts:229`; `server/src/analyzer/attribution-eval/` | after |

Three things depend on the reply's shape without reading `text`:

| # | Dependency | Where |
|---|---|---|
| S1 | Live "Attributed ~N" counter counts `"characterId":` | `sentence-progress.ts:22-25`, used at `analysis.ts:8112` |
| S2 | Chunk budgets assume output is about the size of input | `resolveStage2ChunkCharBudget`, `stage2-chunk.ts:71` |
| S3 | The skill is user-forkable, and a fork describes the full-text shape | `prompt.ts:46-52`; `server/src/config/registry.ts:1253`; `readPrompt`, `server/src/config/prompts.ts:70` |
| S4 | The per-chapter byte mark and the ETA projector assume output is about 1.2 × input | `liveSlot.receivedBytes` high-water `analysis.ts:8104`; `refineEstMs` `:7993` via `projectChapterEstMsFromOutput` `:2135`, ratio `DEFAULT_STAGE2_OUTPUT_RATIO` self-calibrating from completed chapters |

**Consequence.** The units rebuild returns the same `SentenceOutput[]`, text cut from the body with tags removed, so J2, J7 and J9 to J13 are untouched. J8 would not be: with the structure engine off, the narrator default demotes interior quote sentences, so the gate requires the engine on (J8 then does not run). J1 moves to the server (the units builder). J3, J5 and J6 pass by construction on an accepted reply, and J4 does after task 9's refrain fix (see "What happens to the guard"). S1 needs task 7, S2 stays as is (a fallback re-runs the span in full text), S3 is decision 3. S4: in `compact` the ratio self-calibrates after the first chapter and sentence mode replaces byte mode after 5 markers, so no change; in `shadow` the units call forwards nothing to the byte mark, so the mark and the ratio see only full-text calls.

## Design

The design doc is the source of truth; this section restates it at the level a task needs.

### Units (task 3)

A **unit** is the smallest piece the model attributes. The server builds the units for each stage-2 call (one chapter, or one chunk of a chunked chapter) from that call's body text:

1. **Structure spans.** `parseChapterStructure(body, buildNameIndex(roster, conventions))` (`parser.ts:99`; `buildNameIndex`, `dialogue-structure/name-matcher.ts:23`) with its defaults. Each non-empty line is a paragraph split into speech, tag and narration spans at quote seams, so `“Leave it,” said Oduvan.` becomes two units.
2. **Sentences inside each span**, by a new `splitUnitSentences(text, lang)`:
   - it uses the regex `/(?<=[.!?]["')\]]?)\s+/`, today written inline twice (`stage2-chunk.ts:198`, `sentence-progress.ts:13`). It is extracted to one exported constant in a new leaf module with no imports (`server/src/analyzer/sentence-split-re.ts`, so neither consumer gains an import edge), used by `splitParagraphIntoSentences`, `countSentencesHeuristic` and `splitUnitSentences`. The constant carries **no `g` flag** (a shared global regex keeps `lastIndex` state). It is **not** widened (the measured "wide" variant over-split on ellipses);
   - it does **not** split after a word in the language's `abbreviations` list or after a single capital letter plus period (the 63 abbreviation and 9 initial defects measured on English: `Mr. ‖ Fedgewick`, `Seamus T. ‖ Steepe`);
   - `abbreviations` is a new optional field on `LanguageConventions` (`server/src/analyzer/dialogue-structure/types.ts:23-55`). English is seeded with at least Mr, Mrs, Ms, Dr, St, Prof, Sr, Jr, Capt, Lt, Col, Gen, Rev; the single-capital rule is code, not list entries. No other table gets a list in this plan.
3. **Offsets.** Units keep raw offsets into the call's body. The stored sentence text is the body slice with tags cut out, exactly as `rehydrateCompactStage2` does it, so tags map to `emotion` per decision 6.

**Uncovered glyphs.** A non-whitespace character outside every span (a quote glyph, the leading dash) is owned by position, not by guessing whether it opens or closes (a straight `"` is both): a word-free piece is placed by this precedence, first match wins:

1. A word-free piece inside a span (a sentence piece with no word character) joins the nearest unit of its own span.
2. A span that yields no unit (no word character in it) is treated, with the uncovered glyphs touching it, as one word-free piece, placed by rule 4.
3. An uncovered glyph touching a speech span's start joins that span's first unit; one touching its end joins its last unit. **Direct adjacency beats bridged adjacency:** a glyph directly next to a span goes to it, over a span it reaches only across whitespace or other glyphs.
4. Any other word-free piece joins the previous unit in its paragraph, else the next.

Examples (task 3): `He stopped. "... Fine."` gives `He stopped.` and `"... Fine."` (the `...` stays in its span); `"..." He shrugged.` gives one unit (the unit-less span and its quotes go to the next unit); `"A." "B."` gives `"A."` and `"B."` (each middle quote goes to the span it touches directly). A paragraph with no word character at all (an empty `""`, a dash-only line, a `* * *` scene break, Coalfall Chapter One's closing `---`) yields **no unit**. Whitespace between units belongs to no unit. Result: **every non-whitespace character of a paragraph that holds a word character belongs to exactly one unit, and every unit holds a word**, headings and short lines included (decision 2).

**Roster and evidence.** The roster passed to `buildNameIndex` is the call's deduped `stage1.characters` (`analysis.ts:3744-3750`), the same list the prompt shows, so evidence ids line up with the `who` ids the model returns. A unit inherits its span's speaker evidence when that evidence is `source: 'tag-name'` and not `strength: 'weak'`. The prompt does not show it; only U4 reads it. Tests use a committed roster for Coalfall Chapter One (task 3), with the speaker ids the PR A fixture uses (`coalfall`, `maerin`, `oduvan`, `pell`, `wren`).

**Preceding context** (the read-only preamble of a chunked call, `tailParagraphs`, `stage2-chunk.ts:238`) is shown as today and gets no line numbers.

### The prompt (task 5)

A new disk-only skill, `skills/audiobook-sentence-attribution-units.md`, skill name `per_chapter_stage2_units` in `SKILL_FILES` (`prompt.ts:18-40`) and **not** in `SKILL_TO_PROMPT_ID` (`:46-52`). It is the current skill with "What to produce" (`skills/audiobook-sentence-attribution.md:12-77`), "Rules" (`:78-91`) and the tag rule rewritten for units. "Attribution heuristics" (`:125-133`) and "Splitting dialogue from narrative tags" (`:134-177`) are kept word for word; "Emotion delivery (fs-25)" (`:93-123`) is kept word for word **except its last bullet**, the tag rule (`:120-123`), which the design also says to rewrite (see "Where the design and the code disagreed"). The splitting section still matters: it is how the model decides a unit needs a `split`. The rewritten "What to produce" tells the model to copy each unit's first word into `w` (the drift echo, U5), and each units builder variant's closing sentence says so too.

The body is shown twice since 2026-12-26 (#6294): first as the book prints it, inside `<text>` tags, then as numbered lines, one unit per line, a blank line between paragraphs. The numbered part looks like this:

```
1: CHAPTER ONE

2: “Leave it,”
3: said Oduvan.
4: The kettle had already boiled [emphatic] twice.
```

The number is followed by a colon, never brackets, so it cannot look like a parser tag. Tags stay in the unit text for the model to read.

Both builders, `buildStage2ChapterInbox` (`analysis.ts:3443`) and `buildStage2ChunkInbox` (`:3509`), gain a units variant: the body is replaced by the two-part text above (numbered lines alone until 2026-12-26); the lead instruction "For every sentence in the … below, return the speaking character" (`:3465-3466`, `:3554-3556`) is replaced by one asking for one entry per numbered unit; and the closing "All `chapterId` values…" sentence (`:3468`, `:3558`) is replaced by one naming the units shape. The frontmatter's `chapterId:` metadata line stays. The system wrapper names `chapterId` as its camelCase example for every skill (`buildSystemInstruction`, `server/src/analyzer/runner/prompt.ts:79-87`); it becomes skill-aware, giving the units skill an example from its own fields, and is byte-identical for every other skill. The attribution-rules constants (`STAGE2_ATTRIBUTION_RULES` `:3374`, `STAGE2_ATTRIBUTION_RULES_CHUNK` `:3406`) are speaker rules and stay as they are. For `full` each builder's output is byte-identical to today.

### Wire shape (task 4)

Positional tuples, no id, emitted on **one line, minified** (shown here as the model must send it):

```json
{"u":[["CHAPTER","narrator"],["Leave","oduvan",{"e":"angry"}],["said","narrator"],["The","narrator",{"c":0.6,"split":{"start":"twice","who":"valkyrie"}}]]}
```

| Position | Meaning |
|---|---|
| entry | One per unit, in unit order; entry k answers unit k. There is no id: the position is the key. |
| `[0]` `w` | Required string. The unit's first word token (`WORD_TOKEN_RE`, tags cut), copied by the model; never empty, since every unit holds a word. The drift echo (U5). |
| `[1]` `who` | Required string. A roster id or `narrator`. Speaker ids stay strings, not roster numbers: a wrong digit would silently name another speaker and the echo cannot see it, while an unknown string id is demoted downstream as today. |
| `[2]` extras | Optional object, present only when needed: `e` (emotion, the `EMOTIONS` enum as today), `c` (confidence, only below 0.75, decision 5), `split` (`{ start, who, e?, c? }`: `start` is the first words of the second part, copied from inside that unit only; `who` the second part's speaker). At most one split per unit; a split carries no echo, its `start` anchor already ties it to its unit. |

Two schemas, as stage 1 already does (`stage1GrammarSchema`, `capabilities.ts:98`), because the runner sends the grammar and validates with a separate schema (`grammarSchema` / `validationSchema`, `runner/transport-analyzer.ts:58-59`):

- **`stage2UnitsSchema`** (validation, strict, beside `stage2CompactSchema`, `server/src/handoff/schemas.ts:208`): `{ u: z.array(z.tuple([z.string(), z.string(), extras.optional()])) }` with `extras` and `split` `.strict()`. It accepts a 2- or 3-element entry and rejects a 1- or 4-element one and an unknown extras key (checked with zod 4.6.7). The strings have no `.min()`, because `GEMINI_KEYWORDS` has no `minLength` (`schema-adapters.ts:69-73`); U2 enforces non-empty on every engine. The `u` array has no `.min()`; U1 covers an empty reply.
- **`stage2UnitsGrammarSchema`** (sent to every engine): `u` is an array of arrays whose `items` is one schema, `anyOf: [string, extras object]`, with `minItems: 2` and `maxItems: 3`. Server-side positional validation is the strict schema above. **Why not send the tuple:** the runner converts the grammar with `target: 'draft-07'` (`stage-runner.ts:245`), where zod writes a tuple as array-form `items` plus `additionalItems: false`. The Gemini adapter keeps array-form `items` but drops `additionalItems` (not in `GEMINI_KEYWORDS`, `schema-adapters.ts:69-73`), giving "schema (partial)", and Gemini documents `prefixItems`, not array-form `items`. Ollama and the OpenAI-compatible path pass the schema through unchanged (`adaptSchemaForOllama`, `:87-89`; `adaptSchemaForOpenAI`, `:95-97`) to their engines' grammar converters, whose handling of array-form `items` with an optional third element is not verified here. The loose form uses only keywords every adapter carries. Task 4 defines both schemas; task 6 registers the grammar one. The per-engine schema probe (the first on-box step) sends this shape.

A swapped entry (`["oduvan","Leave"]`) passes both schemas and fails U5 as a stray echo.

### Rebuild rules (task 4, pure, `server/src/analyzer/stage2-units.ts`)

A reply is accepted whole or rejected whole.

| Rule | Check | Reject reason |
|---|---|---|
| U1 | The `u` array has exactly N entries, and every entry is well-formed (2 or 3 elements, strings first, extras well-typed; enforced by `stage2UnitsSchema` before the rebuild, so a malformed entry surfaces as `AnalyzerInvalidOutputError`). **The length check alone cannot see a dropped entry balanced by an extra one elsewhere:** the entries between them each hold a neighbour's answer, which U5 catches (two consecutive neighbour echoes, or neighbour echoes over the limit) and U4 may catch. | `length-mismatch` |
| U2 | Every `who` (a unit's and a split's) is non-empty after trimming. A speaker id that is still not on the roster after "A shortened name is read first" (#6489) is **not** rejected here: it goes on as `characterId` and `reconcileSentenceCharacterIds` (`analysis.ts:2902`) demotes it downstream, as for a full-text reply. | `empty-speaker` |
| U3 | A `split.start` is found inside its own unit's text in exactly one place, and not at the unit's first word. Matching is on word tokens (`WORD_TOKEN_RE`, `stage2-compact.ts:54`), ignoring punctuation, quotes, spacing and tag words. No fuzzy match. Zero matches is `split-not-found`; two or more is `split-ambiguous`. Since #6490 a split that splits nothing is ignored, and a few splits found nowhere are dropped ("Revision 2026-12-28"). | `split-not-found` / `split-ambiguous` |
| U5 | The drift echo (below): no 2 consecutive units whose echo is "neighbour", and at most `max(1, floor(0.05 × N))` of the call's N units "neighbour" or "stray" together. Checked before U4. | `shifted` / `echo-mismatch` |
| U4 | The evidence shift check (EV-RUN, next section) does not fire. An independent second check. | `shifted` |

The cut point of a split is the matched first token's start, moved left over a directly preceding closed-vocabulary tag run and contiguous opening marks (so `[emphatic] twice` and `“Run` go with the second part), never across a word. Each part's text and emotion are produced exactly as a unit's. Sentences are numbered 1..M in reading order (M = N + splits) and stamped with the given `chapterId`; absent `confidence` becomes 0.9.

There is no rule like B-trim's V2/V4 to V7: those found copied text in the body, and nothing is copied here. A truncated reply that still parses fails U1 (too few entries).

### The shift check (U4 = EV-RUN)

The earlier whole-call rule (best offset beats as-is by 3 or more, and as-is below half the evidence) was calibrated offline on 109 English calls and caught 0% of 10-unit shift runs and 1% of 30-unit runs: a local run is outvoted by the rest of the chapter. It is replaced by a run rule.

**Ids are compared normalised:** trimmed, NFKC, case-folded, on both sides (`ev` and `who`). Downstream matching is exact (finding 13), so this normalisation exists only so that a reply with case-drifted speaker ids cannot make every unit "wrong both ways" and switch the check off.

**EV-RUN** (`EV_RUN_LENGTH = 2`, offsets ±1). Let `ev[i]` be unit `i`'s strong tag-name evidence and `who[j]` the reply's speaker for unit `j` (its first part's when split). Separately for `d = +1` and `d = −1`:

1. Walk the units carrying evidence, in body order, to the end (never stopping early). The walk's inputs are `Array<string | undefined>`; an index whose entry is undefined on either side is skipped.
2. For unit `i`, let `asIs = (who[i] = ev[i])` and `off = (who[i+d] = ev[i])`; an `i+d` outside 1..N makes `off` false. With `d = +1`, `off` true means entry `i+1` holds unit `i`'s answer: **"+1" means entry k holds unit k−1's answer.**
3. If `asIs = off` (both right or both wrong), skip the unit: it neither extends nor breaks the run.
4. Otherwise, if `off` is true (as-is wrong, offset right) the run grows by one; if `asIs` is true, the run resets to 0.
5. `shifted = longest >= EV_RUN_LENGTH`, over both offsets.

The result carries the longest run over both offsets, its offset (+1 on a tie) and the unit id where it starts, plus every run of at least the run length with its offset and its run-extending unit indices (`{ shifted, longest, offset, atUnit, runs: Array<{ offset, units: number[] }> }`). `evRun`, `echo` and `shRun` are null only when no reply parsed or U1 failed.

**Calibration (offline, 109 English Gemini calls, 13,270 units, `shiftcal-report.md`; its splitter also treated curly `”’` as closers, unlike the shipped regex):** 0 of 109 unshifted calls rejected (bounding the true rate below about 2.7% by the rule of three); 0.9% / 0.6% under 10% neighbour / random noise. Detection of a clean ±1 shift: 24% of 10-unit runs, 45% of 20, 57% of 30, 84% of whole-call (48 / 67 / 75 / 91% of the runs that change at least one evidence unit). `EV_RUN_LENGTH = 1` reaches the ceiling but rejects 10% of clean calls (a tag the model attributed one sentence off); ±2 offsets bought about one point and cost a real false reject.

A single disagreement with tag evidence is not a shift; the structure engine corrects or flags it after acceptance, exactly as today. Shifts of 2 or more units are not tested.

**EV-RUN's own blind spot.** On its own, EV-RUN cannot see a shift run that changes fewer than 2 strong evidence units: 49% of 10-unit runs and a third of 20-unit runs change no evidence unit at all, and 18 of 109 calls have fewer than 2 evidence units. That gap is why the owner chose the drift echo (U5, next section); EV-RUN stays as a second, independent check because it costs nothing and is already calibrated.

### Owner decision: drift echo (U5)

**Owner, 2026-12-11:** option (B), a one-word echo per unit, over (A), accepting EV-RUN's blind spot and relying on the shadow bar alone. Recorded on #2366.

- **Wire:** every entry carries a required `w` as its first element, the unit's first word. Every unit holds a word (N2), so `w` is never legitimately empty. A split carries no echo.
- **Comparison:** both sides are normalised the same way: tags cut, the first `WORD_TOKEN_RE` token taken, case-folded, `’` read as `'`; exact otherwise, no fuzzy match. A `‘` between two letters or digits reads as `'` too, on both sides, because some books print `It‘s`; a split's `start` (U3) is matched the same way. Where a `‘` is glued to the word before it (`said‘Yes`), the echo is also accepted with `‘` as printed, and a `start` found nowhere is searched again that way; an ambiguous one is not. **Known limit:** the structure parser can still cut at a `‘` inside a word, in a book that quotes speech with single marks, and in a double-quote book when a `‘` outside double marks has a `’` later on the same line (`It‘s time, and I don’t know.`); an echo of `It's` then does not match (#6648). So `"Leave`, `[excited] Run`, `Mr.`, `well-known` and `'Tis` echo as `leave`, `run`, `mr`, `well` and `tis`. An echo with no word token is stray. The skill tells the model to skip a leading tag and punctuation.
- **Classes:** a unit's echo is **own** if it matches its own unit's first word token, **neighbour** if it matches unit k−1's or k+1's instead, **stray** if it matches neither. An echo that matches both its own unit and a neighbour counts as own.
- **U5:** reject `shifted` when 2 consecutive units' echoes are neighbour; reject `echo-mismatch` when more than `max(1, floor(0.05 × N))` units are neighbour or stray, counted together (E6). A few isolated typos up to that line are accepted. U5 runs before U4.
- **Result:** `rehydrateUnitsStage2` returns `echo: { own, neighbour, stray }` on accept and on reject, for the shadow record.
- **Cost:** included in the measured figure: positional tuples with the echo are 0.20 to 0.24 of a minified full-text reply (three tokenizers). The 40% token bar stays.
- **Unaffected:** the streamed counter (it counts tuples), SH-RUN (still the independent shadow measure), EV-RUN.
- **Residual (stated in "Limits"):** a shift in which every unit in the run starts with the same word as its neighbour (consecutive lines all starting "He") gives own echoes throughout and passes U5. Short runs pass more often than long ones: 10.4% of 2-unit and 6.0% of 3-unit shifted runs pass U5. EV-RUN still catches some of it.

### Language gate (task 8)

The units path applies to a call only when all hold:

1. the knob `analyzer.stage2.outputShape` is `compact` or `shadow`;
2. `conventionsFor(stageCall.language)` returns a table (`lang/index.ts:14-17`);
3. that language's base code (`'en-GB'` → `'en'`) is in the list in `UNIT_LANGUAGES` for the engine in use when the chapter starts (exported from `stage2-units.ts`, value `{ local: ['en', 'de', 'es', 'fr', 'ja', 'zh', 'ru'], gemini: ['en', 'de', 'es', 'fr'], openai: ['en'] }`);
4. `analyzer.structure.enabled` is on (`server/src/config/registry.ts:1317`; see "Decisions": with the engine off, the narrator default demotes interior quote sentences);
5. `prompt.sentenceAttribution` is not forked (decision 3);
6. the chapter body has no line breaks inside its paragraphs (`hasWrappedLines`, "Wrapped text" below), or it is English and its lines can be joined, whatever the book format (#6301, "Which sources are joined"). In the second case every later step of the chapter reads the joined text.

Otherwise the call is today's full-text call, byte-identical. A skip is logged once per run per reason: `[analysis:stage2-units] skipped: <reason>` with reason `language=<code> engine=<engine>`, `analyzer.structure.enabled is off` or `prompt.sentenceAttribution is forked`. The wrapped-text skip is logged once per chapter instead: `[analysis:stage2-units] skipped: line breaks inside paragraphs ch=<id> (<reason>)`. "The run" is the analysis job: the job creates one latch object beside its `structureBudget` (`analysis.ts:6259`, `:10119`) and passes it to every chapter's `attributeChapterStage2`; a caller that passes none (the eval harness, `server/src/analyzer/attribution-eval/run-eval.ts:217`) gets a fresh one per call. The fork check is lazy: it runs on the first call that would go units, never when the knob is `full`.

### Wrapped text (added 2026-12-24, after PR review)

In this shape the units are the stored sentences, and `parseChapterStructure` makes every physical line a paragraph. A body with line breaks inside its paragraphs (PDF, hard-wrapped `.txt` / `.md`, some EPUB and MOBI) would be stored as sentence fragments, one TTS call each. Such a chapter runs full text, as before the default changed, unless its lines are joined first (#6301, any book format). Joining needs evidence, because some sources put one paragraph on each line with a single newline. Line-by-line verse in an EPUB or MOBI is usually not caught (see "Limits").

`hasWrappedLines(body)` (`wrapped-lines.ts`) is read once per chapter over the whole body, so its chunks agree, and gates `compact` and `shadow` alike. Parser tags and blank lines are ignored; a line is **unended** when its last mark ends neither a sentence nor a quotation. In a German book `“` and `«`, which close `„…“` and `»…«`, also end a line (#6682); in other languages they do not, because English `“` opens a quotation. The chapter is wrapped when either:

- at least 3 unended lines, and at least 2% of line pairs, are followed by a line that starts lowercase; or
- at least 8 unended lines, and at least 20% of line pairs, run into the next line with no blank line between (wraps before capitals, and verse whose lines have no blank line between them).

A false "wrapped" costs only speed, so the rule leans towards full text.

**Calibration** (offline, real parsers, counts only). Damage is the share of a chapter's units that end at a line end inside a sentence, list and heading lines included.

| Source | Books | Chapters | Chapters run full | Books with any / all chapters full |
|---|---|---|---|---|
| Gutenberg `.txt` (hard-wrapped) | 40 | 2335 | 89.6% | 40 / 15 |
| The same, lines joined (control) | 40 | 2152 | 1 chapter | 1 / 0 |
| Standard Ebooks EPUB | 50 | 1374 | 4.9% | 50 / 0 |
| Gutenberg MOBI | 20 | 1994 | 5.6% | 12 / 0 |
| PDF fixtures | 14 | 80 | 95.0% | 13 / 10 |
| Coalfall | 1 | 3 | 0 | 0 / 0 |

Every book in the EPUB sample has at least one full-text chapter (front or back matter, some verse, letters); none runs wholly in full text. The worst chapter of 50 units or more that still gets the short format reads 98.6% damage (one MOBI chapter), then 90.2% (one EPUB chapter); the ones inspected are lists and labels of short lines set apart by blank lines, not wrapped prose. Verse set out the same way also gets the short format (see "Limits"). The lowercase sign alone left verse in: kept `.txt` chapters then had 49.9% damage, against 23.3% with both signs.

### Seam, fallback, knob (task 8)

Inside `callForBody`, when the gate passes and the knob is `compact`:

1. Build the units for `subBody`. If there are none, run full text.
2. Build the units prompt and call `runStage2ChapterUnits` (same arguments as `runStage2Chapter`, except `inputBody` is the rendered numbered lines, so the fallback analyzer's size guard (`server/src/analyzer/index.ts:406`) measures the line numbers too).
3. `rehydrateUnitsStage2(subBody, chapterId, units, reply)`. On accept, return `{ sentences }`; the chunker, coverage guard, structure engine and persistence proceed unchanged.
4. On a reject, or `AnalyzerInvalidOutputError` from the units call, log `[analysis:stage2-units] ch=<n> seq=<k> fallback reason=<reason>`, call `opts.onStreamReset?.()` (below), and run today's `runStage2Chapter` with today's prompt for the same span; return its result as if units were never tried. Since 2026-12-26 a `RequestExceedsTpmError` from the units call takes the same path (`reason=over-tpm`), as does a 413, or a 400 that names a context, token or length limit (`reason=over-limit`).
5. Every other error propagates untouched. `AnalyzerTruncatedError` still reaches the chunker's re-split (`stage2-chunk.ts:439`, `:566`) and never triggers a full-text fallback; it is logged as `fallback reason=truncated` so the reject screen counts it.
6. A test double without `runStage2ChapterUnits` runs full text.

**Live counter across a fallback.** The units call and its fallback share the job's stream `onChunk` and the slot's high-water marks (`analysis.ts:8090-8142`), so without a reset the counter would hold the units count while the full call counts up from 0. `attributeChapterStage2` gains `onStreamReset?: () => void`; the main job passes one that sets `slot.inflightSentences = 0`, the same reset a new section does (`:8196`). The subset job passes none.

**Eval harness.** `attributeChapterStage2` gains `outputShapeOverride?: 'full'`, which skips the gate entirely. The attribution-eval harness passes it (`server/src/analyzer/attribution-eval/run-eval.ts:217`), so an eval run is full text whatever the knob says. Since #6180 the option also takes `'units'`, for measurement only: it skips the knob and the per-engine language list, never the quote-rules, structure-engine or forked-prompt conditions.

The knob: `analyzer.stage2.outputShape`, enum `full | shadow | compact`, default `compact`, env `STAGE2_OUTPUT_SHAPE`, group `analyzer-chunking` (after `analyzer.stage2.coverageRetries`, `server/src/config/registry.ts:212-221`), `apply: 'live'`, `risk: 'medium'`, read through `configValue` once per call. Owed with it: `npm run config:sync` (`server/.env.example`); its row in `docs/wiki/Advanced-Settings.md` section 2 (`:130`) with the intro count going from 115 to 116 (`:14`; `scripts/tests/knob-docs-sync.test.mjs` fails otherwise); no frontend change (the settings page renders any registry enum).

**Cost of a bad call.** A units reply that fails schema validation is retried once by the runner before `AnalyzerInvalidOutputError`: two units generations plus the full-text call. A reply that parses but fails U1 to U5 costs one units generation plus the full-text call. The coverage guard wraps the whole seam (`runStage2WithCoverageGuard`, `stage2-chunk.ts:427`, `:531`), so when the fallback's full-text result fails coverage, each coverage retry runs the units attempt again before its own fallback: worst case per span is `(1 + coverageRetries) × (two units generations + one full-text call)`.

**Handoff key.** `c2-ch{n}` and `c2-ch{n}-c{seq}` from a new `stage2UnitsHandoffKey` beside `stage2HandoffKey` (`protocol.ts:61-63`), with both forms in the `HandoffKey` union (`:35-45`). Files are `<manuscript>-stagec2-ch{n}.json`, which `scripts/diff-analysis-ab.mjs:205` (`/stage2.*-ch\d+\.json$/`) does not match.

### What happens to the guard

| Today's evidence | Under units, accepted reply |
|---|---|
| Coverage ratio low or high (J3) | Cannot occur: units tile the body, and `words()` drops every bracketed tag (`stage2-coverage.ts:128-137`), so `words()` of the sentences equal `words()` of the body. A truncated reply fails U1 or the runner's truncation error. |
| Duplicated block (J4) | **Can occur today, on both shapes:** `findDuplicatedBlock` (`stage2-coverage.ts:267-298`, called at `:381`) flags 4 or more consecutive sentences repeating earlier text at a constant offset, and a body that itself repeats a passage (a refrain) produces exactly that from server-cut text, on every retry. Task 9 makes a repeated sentence count toward a run only when the output holds its text more times than the body does. After that, it cannot occur on an accepted units reply. |
| Ending present (J3) | Always true by tiling. |
| Markers lost (J5) | The leading marker belongs to its unit by the glyph rule, so the sentence opens with the body's own marker. The check stays live as a backstop. |
| Dialogue collapse (J5) | Unchanged and still live (it reads `characterId`), for languages with a `dialogueOpen`. English has none. Since #6494 quoted dialogue has its own measure (see "All dialogue given to the narrator"). |
| Grounding (J6) | Trivially grounded: every sentence is a body slice. |
| Deterministic stop and re-split | Unchanged. |

`validateStage2Coverage` still runs on every accepted result, because the seam sits inside `callForBody`, which `runStage2WithCoverageGuard` wraps (`stage2-chunk.ts:427`, `:531`).

### Streamed counter (task 7)

A units reply counts one per tuple (an opening `[` at nesting depth 2 inside `"u"`), and a split does not count. A full-text reply's count is unchanged byte for byte. Task 7 says how.

### Shadow mode (task 11)

`shadow` makes three calls for every call that passes the gate: the units call, the full-text call **fullA** (`runStage2Chapter` under today's key, whose result is the one used), and a second full-text call **fullB** for the same span with the same prompt, under its own key `f2-ch{n}[-c{seq}]`, reached through a new `StageCall.stage2Control?: true` (beside `stage2CallSeq`, `types.ts:50`) that `TransportAnalyzer.runStage2Chapter` (`runner/transport-analyzer.ts:51-56`) reads to pick `stage2ControlHandoffKey` (a new helper beside `stage2HandoffKey`, `protocol.ts:61-63`, with both forms added to the `HandoffKey` union `:35-45`). fullB's files are `<manuscript>-stagef2-ch{n}.json`, which neither `scripts/diff-analysis-ab.mjs`'s `/stage2.*-ch\d+\.json$/` and `/stage2.*\.json$/` (`:205-206`) nor `readHandoffCalls`'s `REPLY_NAME` (`server/src/analyzer/stage2-compact-replay.ts:31`) matches. fullB is the **control**: it sees the same roster, body and prompt as fullA by construction, so fullB-vs-fullA is the model's own run-to-run disagreement and nothing else.

One record per call is written beside the handoff forensics, at a new path helper next to `outboxPath` (`protocol.ts:76-80`), named `<manuscript>-stagec2-ch{n}[-c{seq}].shadow.json`, or `....r{n}.shadow.json` when an earlier run's record is still there: the server never overwrites a record (an exclusive create, the first free name). `writeInbox` deletes only the outbox, error and raw-attempt files (`protocol.ts:100-115`), **not** a shadow record, so the run sheet clears them between runs. The aggregation drops a record it meets twice (a copy in a second run directory, or one directory passed twice) and reports the count. The record is written in a `finally`, so it records fullA's and fullB's outcomes (result or error class) as well as the units call's. A units-call or fullB error of any kind, truncation included, is recorded and never fails or re-splits the chapter; only fullA's errors propagate.

**Cost:** shadow mode only, one units generation plus two full-text generations per call (plus any runner retries). `compact` never makes fullB.

**The shadow units call and fullB have their own `onChunk`, which forwards nothing to the job:** neither the counter nor the byte mark (S4) sees them. Liveness during them rests on the stage call's `onWaiting` tick (`analysis.ts:8071`).

**One shared comparison, `compareSpeakerMaps(body, a, b)`** (pure, task 4), used for units-vs-fullA and for fullB-vs-fullA alike:

1. Cut the tags out of `body` with an offset map back to raw offsets (the step `buildHaystack` already does, extracted as `cutTagsWithMap`), and cut tags from each sentence's text before locating it.
2. Locate each list's sentences on the cut copy with `locateSentenceRanges` (finding 10) and paint each non-whitespace character with the sentence's normalised speaker and emotion.
3. Return `comparedChars` (characters located in both), `agreeingChars`, `emotionAgreeingChars`, and `unlocatedChars: { a, b }` (non-whitespace characters each side failed to place).

Agreement is per character; the denominator is the characters located in both. Bar 2's two pools use the same records: a record whose fullB threw, or whose either comparison has more than 10% of the body's non-whitespace characters unlocated on either side, is left out of both and counted.

`ShadowRecord` (type and zod schema, exported from `stage2-units.ts`) holds:

- `unitCount`; verdict (`accepted` / reject reason / thrown error class) and detail; fullA's and fullB's outcomes;
- runner retry: whether the units call made two transport calls;
- `unitsVsFullA` and `fullBVsFullA`: `compareSpeakerMaps` counts (`unitsVsFullA` only when the units reply was accepted);
- **emotion**: `emotionAgreeingChars` in both comparisons, and `serverStampedEmotions`, the number of units sentences whose `emotion` came from a tag in the unit because the reply gave none;
- every `onUsage` report of all three calls (`{ usage, kind, model, reasoningLevel }`, task 10), and each call's start and end time;
- **SH-RUN** (`SH_RUN_LENGTH = 3`, offsets ±1, the same walk as EV-RUN over **all** units against fullA mapped onto the units with `mapFullSpeakersOntoUnits`; a unit with no located character is skipped): `shRun` (the walk's result, every run included), plus, when the reply was accepted, `shRunClasses`: one class per run, **`shift`** when the run holds a run-extending unit whose `kind` is not `speech` or whose echo class is `neighbour`, else **`speech-only`**. The same walk with fullB mapped onto the units as the "reply" gives `controlShRun`, from which SH-RUN's false-flag rate is measured;
- `evRun` (U4) and `echo: { own, neighbour, stray }` (U5) from the rebuild;
- the number of splits used;
- `mixedUnits`: units whose located characters fullA gives two different speakers.

There is no "words newly spoken" field and no lenient rebuild: a rejected units reply has no copied text to measure. All three calls report into the same pass accumulator if `withPassEval` wraps the chapter. Shadow is a measurement mode, never a default.

### What happens to PR A's code

`rehydrateCompactStage2`, `stage2CompactSchema`, the replay module and its CLI stay as they are: offline, unreachable from any product path. Task 4 exports `cutTags` and `WORD_TOKEN_RE` from `stage2-compact.ts` (both module-private today, `:54`, `:56`), and extracts the tag-cut-with-offset-map step of `buildHaystack` (`:60-72`) into an exported `cutTagsWithMap` that `buildHaystack` then calls; mechanical changes, PR A's tests stay green untouched.

## Rollout

1. **PR B** (tasks 3 to 13): the units path, the language gate, the knob, shadow mode with its same-run control, the abbreviation and initial fix, the duplicated-block refrain fix, Ollama usage, the aggregation script. Merged with default `full`, so behaviour for every existing install was byte-identical, except the refrain fix (task 9), which changes a verdict only on a body that itself repeats 4 or more consecutive sentences, a false positive today.
2. **On-box, English only.** Order: the schema probe, `shadow` on two English books, then `compact`. Every measured run is made on a **copy** of the book (import it again, or copy its workspace folder), never the operator's working copy. All of this goes into the run sheet (task 13):
   - **Reasoning off.** For both rows, the analyzer's reasoning setting is `off` (the `reasoning` value `StageRunner` reads, `stage-runner.ts:284`); every usage report's `reasoningLevel` confirms it. A with-reasoning run may be reported beside it, never gated.
   - **Schema probe first, one call per engine** (Ollama local; the OpenAI-compatible endpoint with structured output on and off; Gemini `json` and `schema`): one chapter in `shadow`, then read its `stagec2` inbox, outbox and shadow record. It passes when the request was accepted with `stage2UnitsGrammarSchema`, the reply parsed under `stage2UnitsSchema` with exactly N entries each carrying an echo, and the reply was minified (one line). An engine that fails is recorded and left out of the later runs.
   - **Forcing fresh stage-2 calls:** `POST /api/manuscripts/:id/analysis/chapters` with `{ "chapterIds": [<the measured chapters>] }` on a copy already analysed once (finding 12). Never `POST /api/manuscripts/:id/analysis` with `fresh: true`. The job is sticky: closing its SSE stream does not abort it (`analysis.ts:9772-9778`), so the stream is held open with a client that reads to the terminal event (for example `curl -N`) only to know when it ended. A `stage1_shrink_refused` event (`analysis.ts:10549`) means the run failed.
   - **Proof that the run made stage-2 calls:** before copying anything, run `checkRunCalls --chapters <ids> --run-start <iso>` (task 12) on the live `server/handoff/inbox/`. It passes when each measured chapter has at least one stage-2 inbox file (`<manuscriptId>-stage2-ch<N>[-c<seq>].md`) newer than the run start, and in shadow at least one `stagec2` and one `stagef2` file per stage-2 file. `writeInbox` overwrites the inbox file and deletes the matching outbox (`protocol.ts:100-115`), so a fresh mtime is a fresh call. A failure voids the run.
   - **After each run:** copy `server/handoff/inbox/` and `server/handoff/outbox/` out (both hold book text; keep them outside the repo), then delete every `*.shadow.json` before the next run.
   - **Before the forked-prompt, language and structure-engine-off checks**, clear the handoff directory, so "no `stagec2-ch*` file" is a statement about that run.
   The figures come from the committed aggregation script (task 12), not a hand calculation.

   **Minimum sample, per row:** at least 100 units-attempted calls and at least 200,000 compared characters in `unitsVsFullA`. Below either, the row is **insufficient** and is not a pass.

   Go bars (set as the gate for the default flip; since 2026-12-24 they check the live default):
   - **1. Reject rate ≤ 5%.** Reject rate = (units replies rejected by U1 to U5 + units calls ending in `AnalyzerInvalidOutputError` + units calls ending in `AnalyzerTruncatedError`) ÷ units calls attempted (calls that passed the gate), pooled over every shadow run.
   - **2. Speaker disagreement.** Pooled units-vs-fullA disagreement ≤ pooled fullB-vs-fullA disagreement + 0.5 points, where disagreement = 1 − Σ`agreeingChars` ÷ Σ`comparedChars` over the records whose units reply was accepted, per character (`compareSpeakerMaps`), over one record set for both pools: a record whose fullB threw or that is more than 10% unlocated is left out of both (counted and reported). 0.5 points is a starting margin, now measured against a real control. `unlocatedChars` is reported beside each figure.
   - **3. Zero `shift` runs in accepted replies**, counting every run in `shRunClasses`, not only the longest. `speech-only` runs are counted and reported, not gated. SH-RUN's false-flag rate is reported from `controlShRun` (fullB as the reply against fullA).
   - **4. Output tokens ≤ 40%, reasoning off.** Output tokens of a call = `outputTokens` as reported (with reasoning off there are no reasoning tokens to count; a report with `reasoningTokens` > 0 marks a misconfigured run). Pooled over every units-attempted call in the shadow records: (Σ output tokens of the units attempt, both transport calls if the runner retried, + Σ output tokens of fullA for each call whose units reply was not accepted, since compact would have fallen back to it) ÷ Σ output tokens of fullA ≤ 0.40. Because it is pooled and includes fallbacks and rejects, it leaves room for bar 1's 5% reject cap. A units-attempted call any of whose counted calls threw before returning a transport result (a truncation returns one first) has no usage: it is left out of the pool and listed, and if such calls exceed 5% of units-attempted calls the row is `insufficient`. The ratio is null only when a returned result lacks `outputTokens`, and a null ratio makes the row `insufficient`, never a pass. The design expects about 0.22 (0.20 to 0.24 minified across three tokenizers, 0.25 to 0.29 with 5% fallbacks); the `{id, w, who}` object shape measured 0.445 and would fail. The bar compares the tokens each call actually emitted, so a model that pretty-prints is measured as it is (pretty-printed tuples measured 0.41 to 0.45 of a minified full-text reply). Settled without an owner choice: speed is the point of #2366, so a units path that is safe but not faster is not a reason to flip the default.
3. **Default `compact`** (decision 4), English only through `UNIT_LANGUAGES`: made on 2026-12-24 by owner decision, before step 2 was re-run. Gemini was taken out on 2026-12-25. Since 2026-12-29 the languages are set per engine from the #6180 test ("Decision 2026-12-29").
4. **Russian and other table languages:** see "Follow-ups".

**Undo:** set the knob to `full`. Nothing stored changes shape; no migration in either direction.

## Limits

Two of these can voice a sentence with the wrong speaker without any check firing (marked **silent**); the rest reduce the saving or leave a measured residual.

- **Silent: a shift the echo cannot see.** U5 misses a shift in which every unit in the run starts with the same word as its neighbour, for example consecutive lines all starting "He": each echo then matches its own unit. EV-RUN still covers some of it, when the run changes 2 consecutive informative strong evidence units (24% of 10-unit runs offline). U5 shows which unit the model was reading when it wrote an entry, not that the speaker is right: an entry with its own unit's `w` but a neighbour's `who` passes U5 (EV-RUN and SH-RUN are the only checks on that). Short shifted runs pass U5 more often: 10.4% of 2-unit and 6.0% of 3-unit runs. Only ±1 shifts were simulated for EV-RUN and SH-RUN; U5's neighbour test is likewise ±1.
- **U5's tolerance:** up to `max(1, floor(0.05 × N))` of a call's units may carry a neighbour or stray echo (no two neighbours consecutive) and the reply is still accepted; such a unit's speaker is not checked by the echo.
- **Silent: the splitter decides boundaries.** It agreed with 99.2% of the model's boundaries offline and put two speakers in one unit 0.47% of the time overall (English 0.1 to 0.2%). The `split` escape hatch covers a model that notices; one that does not voices that unit in one speaker. The shadow record's `mixedUnits` measures it live.
- **Abbreviation coverage.** An abbreviation missing from the list splits a sentence into two units under the same speaker: not a wrong voice, but each unit is spoken on its own, so the listener hears a sentence end inside a name. English and German have lists in their convention tables; Spanish and French have lists for the unit splitter only (#6180).
- **EV-RUN's false-reject rate** is 0 of 109 offline, which bounds it below about 2.7%, not below 1%; the noise stress (≤ 0.9%) is the supporting evidence. A false reject costs a fallback, never a voice.
- **SH-RUN false flags** (1.4% at 10% neighbour noise offline) are measured live from `controlShRun`; only flags classified `shift` gate the flip, so a speech-only disagreement cannot block it, but a genuine full-text disagreement that crosses a narration or tag unit can.
- **Word-free paragraphs** (an empty `""`, a dash-only line, `* * *`, Coalfall's closing `---`) yield no unit and no stored sentence. They hold no word, so nothing is lost to the coverage guard, and scene-break flags are computed from the body (task 9); a full-text reply that kept such a line as a sentence would differ there.
- **Prompt cost.** The units prompt carries the body twice; measured on 2026-12-26 it reads 23% more input tokens than the long format's. Chunk budgets stay sized for the full-text shape, because a fallback re-runs the same span in full text.
- **Pretty-printing.** The skill asks for one minified line, and no grammar forces it. A model that indents its reply spends about twice the tokens (pretty-printed tuples measured 0.41 to 0.45 of a minified full-text reply, though only 0.28 to 0.30 of today's raw replies, which are pretty-printed too) and can miss the 0.40 bar; the bar reads emitted tokens, so this shows up rather than hiding.
- **Gemini JSON mode with no schema** (a Gemma model, `json` chosen, or a recorded `schema` rejection; see "Decision 2026-12-30") relies on the prompt alone for the shape; the runner's one validation retry applies.
- **Other readers of stage-2 files.** The attribution-eval harness calls `attributeChapterStage2` directly and passes `outputShapeOverride: 'full'`, so it never takes the units path. `scripts/diff-analysis-ab.mjs` and `readHandoffCalls` do not see `stagec2` or `stagef2` files.
- **Structure engine off** (`analyzer.structure.enabled`): units are skipped for the run, so the saving is lost there.
- **Wrapped chapters** the join rule refuses, and those in other languages than English, run full text, so the saving is lost there (#6301).
- **The wrapped-text rule can miss.** A chapter with only one or two wrapped lines, or wrapped lines that are under 2% of it, still gets the short format, and those sentences are cut at the line end. So is a list of unended lines set apart by blank lines.
- **Line-by-line verse in an EPUB or MOBI usually gets the short format.** The extractors leave a blank line after each verse line when the source has a newline after `<br/>`, or puts each line in its own `<p>`, so the second sign counts nothing, and each line is stored as its own sentence. PR review ran the detector over 100 EPUB books: 34 chapters of 50 units or more stay short with at least 25% of their units cut at a line end, in 15 of the books (mostly poetry collections, but some novels too). Accepted: ignoring blank lines in the second sign would send 292 of the 2,891 EPUB chapters to full text, up from 134. The effect on the audio was not measured.
- **A body that holds `</text>`** closes the prose block early. The text after it is the same book text the long format sends unwrapped, and the reply is checked the same way.

## Follow-ups (not tasks here)

- **Russian on Gemini and on an OpenAI-compatible endpoint.** Russian is on for the local engine only (#6593, [plan 308](308-stage2-format-matrix.md#russian-on-the-local-model-2026-12-30-6593)). The comparison's passages are from private books, so it was not run on Gemini.
- **Each language not in the table yet**: a measurement, then a one-line PR. es, fr, de, zh and ja were measured in #6180, and Russian on the local model on 2026-12-30 (#6593).
- **Raising the stage-2 chunk budget** once units are the default; blocked while a fallback needs the full-text budget.

## Architectural impact

- **New seams:** `analyzer/stage2-units.ts` (pure: builder, rebuild, EV-RUN, SH-RUN, `compareSpeakerMaps`); `analyzer/sentence-split-re.ts` (the shared regex, a leaf); `analyzer/stage2-output-shape.ts` (the gate and run latch, reads `readPrompt`); `analyzer/stage2-units-aggregate.ts` and its CLI (offline); the optional `Analyzer.runStage2ChapterUnits`; `stage2UnitsSchema` and `stage2UnitsGrammarSchema`; the `c2-ch{n}` key; `StageCall.onUsage`; Ollama `usage`; the `onStreamReset` and `outputShapeOverride` options of `attributeChapterStage2`; the `analyzer.stage2.outputShape` knob; the disk-only units skill; the optional `LanguageConventions.abbreviations`.
- **Invariants preserved:** OpenAPI stays the type source of truth; `SentenceOutput` with required `text` is the only shape past the seam; no new `server/src/gpu/` import edge; no `cast.json` or `state.json` write added or moved.
- **Migration:** none. A cached chapter is reused whichever shape produced it.
- **Reversibility:** the knob. With `full`, the new code is not reached.

## Invariants to preserve

1. Everything after the seam receives `SentenceOutput[]` with non-empty `text` (`schemas.ts:130-189`).
2. With the knob at `full`, stage-2 prompts, requests, handoff filenames and results are byte-identical to before this plan, and the fork check does not run (snapshot test, task 8). The one deliberate exception is task 9's refrain fix to the duplicated-block check, which changes a verdict only on a body that repeats 4 or more consecutive sentences itself. Ollama's `AnalyzerTruncatedError` message gains its output-token count once task 10 reports usage (`server/src/analyzer/errors.ts:110-115`), and the failure detail gains `tokens=` (`server/src/routes/failure-taxonomy.ts:1245`); the text `output truncated (reason=` appears in no test, nor does `engine=ollama reason=`.
3. A units reply is never partly used. It is accepted whole or discarded whole.
4. Rebuilt sentences tile the body: the `words()` tokens of the sentences, in order, equal the `words()` tokens of the body.
5. Rebuilt sentence text carries no closed-vocabulary `[tag]`, and equals what `extractInlineEmotion` returns for its body slice with the tags cut.
6. A leading dialogue marker or opening quote is in the same sentence as the words it introduces.
7. `validateStage2Coverage` still runs on every accepted result.
8. *(Replaced.)* The units reply carries an index by design; no code path trusts it unchecked: U1 checks completeness and order, U5 (the echo) checks every unit for a shift, U4 (EV-RUN) checks again wherever strong evidence lets it, and the shadow's SH-RUN measures independently (see "Limits").
9. Truncation (`AnalyzerTruncatedError`) still reaches the chunker's re-split and never triggers a full-text fallback; it is logged as `fallback reason=truncated` so the reject screen counts it.
10. The units and full skills share "Attribution heuristics" and "Splitting dialogue from narrative tags" word for word, and "Emotion delivery" except its tag-rule bullet.
11. Units tile every non-whitespace character of a paragraph that holds a word character exactly once, and every unit holds a word. A paragraph with no word character (Coalfall Chapter One's closing `---`) yields no unit.
12. `stage2-units.ts` is pure: no I/O, no model calls, no config reads.
13. A chapter whose body has line breaks inside its paragraphs (`hasWrappedLines`, decided on the whole body) takes the units path, in `compact` or `shadow`, only with its lines joined: an English chapter whose text `joinWrappedLines` accepts, whatever the book's format (#6301). Otherwise its prompt is the full-text one, byte for byte, on the stored lines. Within one chapter every call reads the same text.

## Task breakdown

Eleven tasks (3 to 13), all **PR B** (merged), in order; tasks 14 to 18 are the 2026-12-24 revision, one new PR. Tasks 1 and 2 are PR A (merged; see "History"). **Each task is one commit**: one coherent change, its tests, and its mutation checks (the implementer applies each listed mutation, sees the named test go red, reverts it, and says so in the commit message). No task needs a model or GPU; every analyzer is a test double.

Test commands: every test file below runs in the main server battery with `npm --prefix server run test -- <paths relative to server/>`. `src/analyzer/gemini.test.ts` is in `SLOW_FILES` (`server/vitest.config.slow.ts:45-57`) and runs only with `npm --prefix server run test:slow -- src/analyzer/gemini.test.ts`. No new test file belongs in `SLOW_FILES`.

Fixtures: a chapter body in any test comes from the real parser, never the markdown read raw, the way `stage2-compact.test.ts:17-20` does it: `parseText(read('../__fixtures__/the-coalfall-commission.md'), { format: 'markdown', extractorVersion: MANUSCRIPT_EXTRACTOR_VERSION }).chapters.find((c) => c.title.startsWith('Chapter One'))!.body`. Its line 29 carries a `!` inside a quote, so the parsed body holds an `[excited]` tag. The committed full-text attribution is `server/src/analyzer/__fixtures__/stage2-compact/coalfall-ch1.full.json` (PR A). Coalfall holds no abbreviations or initials, so those cases use a synthetic paragraph. No copyrighted text in any fixture.

### Task 3. Units builder

*Benefit (technical):* the server owns segmentation, in one pure function whose tiling can be proven before any model sees it.

- **What:** extract the sentence regex to one exported constant, no `g` flag, in a new leaf module, used by `splitParagraphIntoSentences` and `countSentencesHeuristic` (outputs unchanged); add optional `abbreviations?: string[]` to `LanguageConventions` and seed `en`; `splitUnitSentences`; `buildStage2Units` with the glyph and word-free rules and evidence inheritance; `UNIT_LANGUAGES`; the committed Coalfall roster fixture.
- **Interfaces:**
  - `sentence-split-re.ts` (new, no imports): `export const SENTENCE_SPLIT_RE` (name the implementer's; the one definition all three splitters use).
  - `stage2-units.ts`: `export const UNIT_LANGUAGES: readonly string[] = ['en']`; `export function splitUnitSentences(text: string, lang: string): Array<{ start: number; end: number }>` (offsets into `text`, whitespace-trimmed); `export interface Stage2Unit { id: number; start: number; end: number; paragraph: number; kind: 'speech' | 'tag' | 'narration'; evidence?: string }` (raw offsets into the body; `kind` is the span's, read by SH-RUN's classification; `evidence` = strong tag-name `characterId`); `export function buildStage2Units(body: string, roster: Stage1Output['characters'], conventions: LanguageConventions): Stage2Unit[]`.
- **Files:** `server/src/analyzer/sentence-split-re.ts` (new); `server/src/analyzer/stage2-chunk.ts` (`:198`); `server/src/analyzer/sentence-progress.ts` (`:13`); `server/src/analyzer/dialogue-structure/types.ts` (`:23-55`); `server/src/analyzer/dialogue-structure/lang/en.ts`; `server/src/analyzer/stage2-units.ts` (new); `server/src/analyzer/stage2-units.test.ts` (new); `server/src/analyzer/__fixtures__/stage2-units/coalfall-ch1.roster.json` (new: `Stage1Output['characters']` for `coalfall`, `maerin`, `oduvan`, `pell`, `wren`, with names and aliases from the Coalfall text so `buildNameIndex` resolves its dialogue tags; no copyrighted text).
- **Acceptance:**
  - Tiling on Coalfall Chapter One: for every non-whitespace character of a paragraph that holds a word character, exactly one unit's `[start, end)` contains it; the closing `---` paragraph is covered by no unit (named in the test); every unit's tag-cut slice holds a `WORD_TOKEN_RE` token; units are ordered, non-overlapping, numbered 1..N; no unit's slice starts or ends with whitespace.
  - Word-free cases on synthetic paragraphs: `He said "" and left.` (the empty pair joins the previous unit); `"Wait` with no closing mark (the opener joins `Wait`); a word-free piece at a paragraph's start joins the next unit; a paragraph holding only `—`, and one holding only `* * *`, yield no unit, and the units on either side are unchanged. Precedence: `He stopped. "... Fine."` gives two units, the second `"... Fine."`; `"..." He shrugged.` gives one unit; `"A." "B."` gives `"A."` and `"B."`.
  - `countSentencesHeuristic` and `splitParagraphIntoSentences` keep their existing tests green untouched, and a test asserts the shared constant's `flags` contain no `g`.
  - `“Leave it,” said Master Oduvan, without looking up.` (from Coalfall line 11) yields the units `"Leave it,"` (with both its quote glyphs; the parsed body uses whatever glyphs the fixture has) and `said Master Oduvan, without looking up.`; the unit for `Leave it,` carries `evidence: <Oduvan's roster id>`.
  - `"Go,"she said.` yields `"Go,"` and `she said.` (the closing quote stays with `Go,`).
  - With the `ru` table, `— Идём, — сказала она.` yields a first unit starting with the leading `—` (the builder supports every table; the gate decides which languages run).
  - `splitUnitSentences('Mr. Fedgewick met Seamus T. Steepe. They left.', 'en')` returns 2 ranges, the first ending at `Steepe.`; `'Dr. No. Then Rev. Green spoke.'` does not split after `Dr.` or `Rev.`; `'He ran. She hid! Did he? Yes.'` returns 4 ranges.
  - A unit whose span carries `strength: 'weak'` evidence has no `evidence`.
  - `splitParagraphIntoSentences` returns the same output as before for its existing tests (they stay green untouched).
  - zh/ja: either a CJK split or a thrown error; a test pins that `UNIT_LANGUAGES` contains neither `zh` nor `ja`. (Superseded 2026-12-29: #6180 added the CJK split, and both are on for the local model.)
  - Mutations: give an uncovered glyph that touches a speech span's end to the following unit; make a word-free paragraph a unit; give a word-free piece to the next unit when a previous one exists; send an in-span word-free piece to the previous unit across the span boundary (the `... Fine.` case goes red); let bridged adjacency win (the `"A." "B."` case goes red); drop the abbreviation guard; drop the single-capital rule; take evidence from weak tags too; widen the regex to split after `…`. Each turns a named test red.
  - `npm --prefix server run test -- src/analyzer/stage2-units.test.ts src/analyzer/stage2-chunk.test.ts src/analyzer/sentence-progress.test.ts src/analyzer/dialogue-structure` passes; `npm run typecheck` passes.
- **Not in scope:** the prompt rendering of units (task 5); any `abbreviations` list other than `en` (German, Spanish and French came later); any change to `parseChapterStructure`.

### Task 4. Units schema and the rebuild

*Benefit (technical):* the whole safety argument (U1 to U5) lives in one pure, exhaustively testable function.

- **What:** `stage2UnitsSchema` (strict, validation), `stage2UnitsGrammarSchema` (sent to engines) and the type; export `cutTags` and `WORD_TOKEN_RE` from `stage2-compact.ts` and extract `cutTagsWithMap` from `buildHaystack` (no behaviour change); `rehydrateUnitsStage2` with U1 to U5, split cutting, tag→emotion, the echo check and EV-RUN; the run walk shared by EV-RUN and SH-RUN; `compareSpeakerMaps`; `mapFullSpeakersOntoUnits` (used by the tests here, task 9, task 11 and task 12).
- **Interfaces:**
  - `schemas.ts`: `export const stage2UnitsSchema`, `export const stage2UnitsGrammarSchema`, `export type Stage2UnitsOutput`.
  - `stage2-compact.ts`: `export function cutTagsWithMap(body: string): { text: string; kept: number[] }` (`kept[i]` is the raw offset of cut-text character `i`).
  - `stage2-units.ts`: `export type UnitsRejectReason = 'length-mismatch' | 'empty-speaker' | 'split-not-found' | 'split-ambiguous' | 'shifted' | 'echo-mismatch'`; `export function normaliseEcho(text: string): string | null` (tags cut, the first `WORD_TOKEN_RE` token, case-folded, `’`→`'`; null when there is none), applied to both the unit text and `w`; `export function echoStrayLimit(unitCount: number): number` (`max(1, floor(0.05 × N))`, applied to neighbour plus stray); `export function classifyEchoes(body: string, units: Stage2Unit[], echoes: string[]): Array<'own' | 'neighbour' | 'stray'>`; `export const EV_RUN_LENGTH = 2`; `export const SH_RUN_LENGTH = 3`; `export function normaliseSpeakerId(id: string): string` (trim, NFKC, case-fold); `export function findShiftRuns(expected: Array<string | undefined>, reply: Array<string | undefined>, runLength: number): { shifted: boolean; longest: number; offset: 1 | -1 | null; atUnit: number | null; runs: Array<{ offset: 1 | -1; units: number[] }> }` (the walk of "The shift check", to the end, for d = +1 and −1; `shifted = longest >= runLength`; +1 on a tie; `runs` holds every run of at least `runLength` with its run-extending unit indices; an index undefined on either side is skipped; ids normalised inside; `export type ShiftRun` is its return type); `export function rehydrateUnitsStage2(body: string, chapterId: number, units: Stage2Unit[], reply: Stage2UnitsOutput): { ok: true; sentences: SentenceOutput[]; splits: number; serverStampedEmotions: number; evRun: ShiftRun; echo: EchoCounts } | { ok: false; reason: UnitsRejectReason; detail: string; evRun: ShiftRun | null; echo: EchoCounts | null }` (`EchoCounts = { own: number; neighbour: number; stray: number }`; `evRun` and `echo` are null only on a U1 failure); `export function compareSpeakerMaps(body: string, a: SentenceOutput[], b: SentenceOutput[]): { comparedChars: number; agreeingChars: number; emotionAgreeingChars: number; unlocatedChars: { a: number; b: number } }` (see "Shadow mode"); `export function mapFullSpeakersOntoUnits(body: string, units: Stage2Unit[], full: SentenceOutput[]): { speakers: Array<string | undefined>; mixedUnits: number }` (per unit, the speaker of the full-text sentence covering most of its located characters, located on the tag-cut body).
- **Files:** `server/src/handoff/schemas.ts` (after `:222`, type beside `:254`); `server/src/handoff/schemas.test.ts`; `server/src/analyzer/stage2-compact.ts` (`:54`, `:56`, `:60-72`); `server/src/analyzer/stage2-units.ts`; `server/src/analyzer/stage2-units.test.ts`; `server/src/analyzer/stage2-units.compare.test.ts` (new).
- **Acceptance:**
  - Round trip on Coalfall: units from task 3, a reply built from `mapFullSpeakersOntoUnits(body, units, coalfallFull.sentences).speakers` is accepted; **no unit is left unmapped** (the tagged `[excited]` sentence included, which an exact search on the raw body would miss); sentences numbered 1..N, `chapterId` as given; invariants 4, 5, 6 and 11 hold; no sentence text contains `[`.
  - `compareSpeakerMaps(body, full, full)` on Coalfall: `agreeingChars === comparedChars`, both `unlocatedChars` 0. Changing one sentence's speaker lowers `agreeingChars` by exactly that sentence's non-whitespace character count. The rebuilt units sentences against the full fixture they were mapped from: `agreeingChars === comparedChars`.
  - Tags: the unit holding `[excited] Run, you fools` stores text without the tag and `emotion: 'excited'` when the reply gave none, the reply's own value when it gave one.
  - Absent `confidence` comes back 0.9; a present one is kept; a split part's own `confidence` and `emotion` apply to that part.
  - Split: on a synthetic one-unit body `The kettle had already boiled [emphatic] twice and Valkyrie laughed.` a split with `start: "twice and Valkyrie"` yields two sentences, the second starting at the tag's position and carrying no tag in its text; `splits` is 1 and the sentence count is N + 1.
  - One case per reject reason: one entry too few, one too many, and an empty `u` array (`length-mismatch`); a dropped entry at unit 10 balanced by an extra one at unit 30 (length N) is rejected by U5, not U1 (`shifted`, the stretch between holding neighbour echoes); `who: "  "` on an entry and on a split (`empty-speaker`); a swapped entry (`[who, w]`) counts one stray; a split start absent from its unit, and one equal to the unit's first word (`split-not-found`); a split start occurring twice in its unit (`split-ambiguous`).
  - Test replies carry each unit's correct echo unless a case says otherwise (a helper builds `w` from the units), so the EV-RUN cases below test U4 with U5 passing.
  - U5 on Coalfall: a reply whose **10-unit run** is shifted by +1 in both `who` and `w` (each unit takes its neighbour's entry), over a stretch holding **no strong evidence unit** (asserted first), is rejected `shifted` by U5; the same at −1. One unit's echo replaced by a typo (`stray`) is accepted with `echo.stray === 1`. On a synthetic 40-unit body, 2 strays (exactly 5%, the limit) are accepted and 3 are rejected `echo-mismatch`; on a 10-unit body the limit is 1. On the 40-unit body, 3 isolated, non-adjacent neighbour echoes (no two consecutive) are rejected `echo-mismatch`, and 1 neighbour plus 1 stray is accepted. Echo normalisation: units starting `"Leave`, `[excited] Run`, `Mr.`, `well-known` and `'Tis` are `own` for echoes `Leave`, `Run`, `mr`, `well-known` and `’Tis`. An echo differing only in case or in `’` vs `'` is `own`. A unit whose first word equals its neighbour's counts `own`. `w: ""` is `stray`. A split carries no `w` and is accepted.
  - EV-RUN on Coalfall: a reply equal to the round-trip reply but with a **10-unit run** shifted by +1 (each unit in the run takes its neighbour's speaker), placed where the shift changes at least 2 strong evidence units (the test asserts that first), is rejected `shifted` with `evRun.offset === 1` (entry k holds unit k−1's answer) and `atUnit` inside the run; the same at −1. A walk that finds a run of 2 early and a run of 3 later reports `longest: 3` (it walks to the end) and both runs in `runs`; an index undefined in the reply is skipped like one undefined in `expected`; equal runs at +1 and −1 report +1. A U1 failure returns `evRun` and `echo` null; a U3 failure returns both set. The same 10-unit shift placed over a stretch where it changes at most 1 evidence unit is **accepted**: the test is named for the blind spot it documents.
  - EV-RUN on hand-built arrays: one evidence disagreement that the neighbour's speaker would fix is accepted (run 1); two such units separated by a unit where as-is and offset are both right are rejected (a skipped unit neither extends nor breaks the run); two separated by a unit where only as-is is right are accepted (the run resets); a reply whose speaker ids are the shifted ids upper-cased is still rejected (normalised comparison); `longest`, `offset` and `atUnit` are exact.
  - `stage2UnitsSchema` accepts a 2-element and a 3-element entry; rejects a 1-element and a 4-element entry, a number in position 0 or 1, an extras object with an unknown key (`text`, `chapterId`, `w`), and a `split` with an unknown key; it accepts `""` in position 0 (U5 makes it stray); its draft-07 JSON has no `minLength`. `stage2UnitsGrammarSchema`'s draft-07 JSON contains no array-form `items`, no `additionalItems` and no `prefixItems`, and accepts every reply `stage2UnitsSchema` accepts (the same cases parsed with both).
  - Mutations: drop U5 (the no-evidence 10-unit shift case goes red); compare echoes without case-folding (the case-only echo case goes red); normalise only `w`, not the unit (the `"Leave` and `[excited] Run` cases go red); use a fixed 5% limit (the 10-unit case goes red); count only strays against the limit (the isolated-neighbours case goes red); report only the longest run (the `runs` case goes red); stop the walk at the first run reaching the length (the walk-to-end case goes red); count a both-matching echo as neighbour (the same-first-word case goes red); reject at the first stray (the single-typo case goes red); check only the length for U1 and skip U5 (the balanced drop-and-extra case goes red); send the strict tuple as grammar (the grammar-schema assertion goes red); search the whole body instead of the unit for `split.start`; set `EV_RUN_LENGTH` to 1 (the run-1 acceptance case goes red); treat a skipped unit as breaking the run; walk only d = +1 (the −1 case goes red); compare raw ids (the upper-case case goes red); locate on the raw body instead of the tag-cut copy (the no-unmapped-unit case goes red); return the raw slice instead of the tag-cut text.
  - `npm --prefix server run test -- src/analyzer/stage2-units.test.ts src/analyzer/stage2-units.compare.test.ts src/analyzer/stage2-compact.test.ts src/analyzer/stage2-compact-replay.test.ts src/handoff` passes; `npm run typecheck` passes.
- **Not in scope:** any caller in the product; the prompt; the knob.

### Task 5. Units skill and units prompt variants

*Benefit (technical):* the model is told the shape in words, so units work where no grammar is enforced (Gemini JSON mode, an endpoint with structured output off).

- **What:** the skill file; `per_chapter_stage2_units` in `SKILL_FILES` only; `renderUnitLines`; a units variant of both stage-2 prompt builders (lead instruction and closing sentence replaced); a skill-aware camelCase example in `buildSystemInstruction`.
- **Interfaces:** `stage2-units.ts`: `export function renderUnitLines(body: string, units: Stage2Unit[]): string` (`<id>: <raw unit slice>` one per line, a blank line where `paragraph` changes, tags kept). `analysis.ts`: `buildStage2ChapterInbox(manuscriptId, title, stage1, chapter, firstPersonId, unitLines?: string)` and `buildStage2ChunkInbox(manuscriptId, title, stage1, chapter, subBody, precedingContext, firstPersonId, lastSpeakerId, unitLines?: string)`; `unitLines` present selects the units variant.
- **Files:** `skills/audiobook-sentence-attribution-units.md` (new); `server/src/analyzer/runner/prompt.ts` (`:18-40`, `buildSystemInstruction` `:79-87`); `server/src/routes/analysis.ts` (`:3443-3499`, `:3509-3586`); `server/src/analyzer/stage2-units.ts`; `server/src/analyzer/runner/stage2-units-skill.test.ts` (new); `server/src/routes/analysis.stage2-units-prompt.test.ts` (new).
- **Acceptance:**
  - "Attribution heuristics" and "Splitting dialogue from narrative tags" are byte-identical between the two skill files; "Emotion delivery (fs-25)" is identical except its last bullet.
  - The units skill's JSON example parses under `stage2UnitsSchema`; no line asks for `text` or `chapterId`; it says to return one tuple per numbered line in order with no id, **on one line, minified, with no spaces or indentation**, that element 0 `w` is a copy of the unit's first word, skipping a leading `[tag]` and punctuation (every unit has one), that `split.start` is the first three words of the second part copied from inside that unit, and how a `[tag]` in a unit maps to `emotion`.
  - `loadSkill('per_chapter_stage2_units')` returns the file, and still does when `prompt.sentenceAttribution` is forked.
  - `renderUnitLines` on a two-paragraph synthetic body gives the exact expected string, including the blank line and a kept `[emphatic]` tag.
  - Each builder with no `unitLines` returns a string byte-identical to a snapshot taken before this task's change (the snapshot is committed first, in this task, from the unchanged builders); with `unitLines` it contains the numbered lines, not the raw body, and contains neither "For every sentence in the" nor "All `chapterId` values" (the frontmatter's `chapterId:` line stays); the chunk variant keeps its preceding-context block un-numbered.
  - `buildSystemInstruction(skill, 'en', 'per_chapter_stage2_units')` contains no `chapterId`; for `per_chapter_stage2` and every other skill name it is byte-identical to before (snapshot committed first).
  - The registry's knob and prompt counts are unchanged.
  - Mutations: change one word in the units skill's "Splitting" section; add `"text"` to the units example; drop `w` from an example tuple (the schema-parse assertion goes red); indent the example (the one-line assertion goes red); leave the `chapterId` sentence in the units chunk builder; leave the sentence lead instruction in the units chapter builder; keep the `chapterId` example in the units system instruction; number the preceding-context lines.
  - `npm --prefix server run test -- src/analyzer/runner src/routes/analysis.stage2-units-prompt.test.ts src/analyzer/stage2-units.test.ts` passes; `npm run test:hooks` passes.
- **Not in scope:** sending the skill to a model; changing a word of the existing skill; the fork rule (task 8).

### Task 6. Analyzer plumbing

*Benefit (architectural):* every engine and the fallback chain reach the units shape through the one runner, with no per-engine code.

- **What:** optional `runStage2ChapterUnits` on `Analyzer`; its implementation in `TransportAnalyzer`; the `withEndpointId` wrapper in `OpenAIAnalyzer`; unconditional forwarders with `!` in `FallbackAnalyzer` (same `pass: 'stage2'` routing as `runStage2Chapter`) and in the lazy proxy; `stage2UnitsHandoffKey` and the two `HandoffKey` forms; `stage2UnitsGrammarSchema` in `STAGE_GRAMMAR_SCHEMAS`.
- **Interfaces:** `runStage2ChapterUnits?(manuscriptId: string, chapterId: number, promptMd: string, call: StageCall): Promise<Stage2UnitsOutput>`; `export function stage2UnitsHandoffKey(chapterId: number, seq?: number): HandoffKey` returning `c2-ch{n}` or `c2-ch{n}-c{seq}`.
- **Files:** `server/src/analyzer/types.ts` (after `:152-157`); `server/src/analyzer/runner/transport-analyzer.ts` (beside `:51-63`); `server/src/analyzer/openai.ts` (beside `:100-102`); `server/src/analyzer/index.ts` (`:321-330`, beside `:450-453`); `server/src/handoff/protocol.ts` (`:35-45`, `:61-63`); `server/src/analyzer/capabilities.ts` (`:97`); tests: `server/src/analyzer/runner/transport-analyzer.units.test.ts` (new), `server/src/analyzer/fallback.test.ts`, `server/src/analyzer/openai-analyzer.test.ts`, `server/src/analyzer/runner/schema-adapters.test.ts`, `server/src/analyzer/capabilities.test.ts` (`:52` name list), `server/src/handoff/protocol.test.ts`.
- **Why the schema joins `STAGE_GRAMMAR_SCHEMAS`:** `capabilities.test.ts` pins the list as the grammar schemas the runner sends, with one exception since #6593: `stage2UnitsWordGrammarSchema`, sent for a Russian short call, stays out. The list also feeds the catalog's label of what an engine's adapter keeps of the grammars, and Gemini's adapter drops `pattern`: listing it would label Gemini "schema (partial)" for a grammar it is never sent. It does not change what the model Test action probes unless `stage2UnitsGrammarSchema` is the largest (`largestStageSchema`, `capabilities.ts:114`); the existing test at `capabilities.test.ts:40-48` recomputes the largest either way, and this task asserts which one it is.
- **Acceptance:**
  - The units call sends skill `per_chapter_stage2_units`, `stage2UnitsGrammarSchema` as grammar and `stage2UnitsSchema` as validation schema, and key `c2-ch{n}` (or `c2-ch{n}-c{seq}` with `stage2CallSeq`).
  - The full-text call's key, skill and schema are unchanged (existing tests green untouched).
  - With the primary unreachable, a units call lands on the fallback analyzer's units method; the lazy proxy forwards it.
  - An `OpenAIAnalyzer` units call carries its endpoint id.
  - The Gemini adapter drops nothing from `stage2UnitsGrammarSchema` (empty `dropped`); the same adapter on `stage2UnitsSchema` drops `additionalItems` (pinned, so the reason for two schemas stays visible).
  - `outboxPath(m, stage2UnitsHandoffKey(3))` ends in `-stagec2-ch3.json` and does not match `/stage2.*-ch\d+\.json$/`.
  - Mutations: the `FallbackAnalyzer` forwarder calls `runStage2Chapter`; the units grammar is `stage2ChapterSchema`; the units grammar is the strict `stage2UnitsSchema`; the key is built with `stage2HandoffKey`.
  - `npm --prefix server run test -- src/analyzer src/handoff` passes; `npm --prefix server run test:slow -- src/analyzer/gemini.test.ts` passes; `npm run typecheck` passes.
- **Not in scope:** calling the method from the route; per-engine prompt or payload changes.

### Task 7. Streamed counter for units

*Benefit (user):* the analysing view's "Attributed ~N" counter keeps moving on a units call.

- **What:** `countStreamedSentences` counts one per tuple when the buffer is a units reply, and exactly as today otherwise. Detection: the first JSON key in the buffer is `u`, after skipping leading whitespace and an optional opening code fence (such as a `json`-labelled one, which some models emit despite the prompt). Counting: one left-to-right scan that tracks bracket depth outside strings (a string ends at an unescaped `"`; `\"` and `\\` handled), counting each `[` that opens at depth 2 (the `u` array is depth 1). A `[` inside a string (a `[tag]` copied into a split `start`) does not count, and a split is an object, so it does not count. Robust to whitespace and newlines between tokens, so a pretty-printed reply counts the same. Resetting the count when a units call falls back is task 8's `onStreamReset`, not this function's.
- **Files:** `server/src/analyzer/sentence-progress.ts:22-25`; `server/src/analyzer/sentence-progress.test.ts`.
- **Acceptance:**
  - The three existing `countStreamedSentences` tests (`sentence-progress.test.ts:17-29`) pass untouched.
  - `'{"sentences":[{"id":1,'` counts 0.
  - `'{"u":[["Leave","oduvan"],["said","narrator",{"split":{"start":"x","who":"b"}}],["The'` counts 3; `'{"u":['` counts 0.
  - `'{"u":[["[x] y","a"],["z"'` counts 2 (the `[` inside a string does not count); a string holding `\"[` does not end the string early.
  - `'  \n{"u":[["a","b"],["c"'` counts 2, the same buffer behind an opening fence line counts 2, and the same reply pretty-printed over several lines counts 2; a full-text buffer behind the same fence counts as today.
  - Mutations: count every `[` (the string case goes red); count at depth 1 (every case goes red); count `"who":` (all tuple cases go red); detect the shape only at buffer offset 0 (the whitespace and fence cases go red); ignore escapes inside strings (the escaped-quote case goes red).
  - `npm --prefix server run test -- src/analyzer/sentence-progress.test.ts` passes.
- **Not in scope:** the route's `onChunk` handler (`analysis.ts:8090-8142`), which calls the counter unchanged; its reset on fallback is task 8.

### Task 8. Knob, gate and seam

*Benefit (user):* the faster path exists and can be switched on, and a bad reply costs time, never a wrong voice.

- **What:** the registry entry with options `full | compact` (task 11 adds `shadow`), default `full`; `config:sync`; the wiki row and count; the gate and run latch module; the units branch with per-call fallback in `callForBody` (`inputBody` = the rendered lines); the latch threaded from both jobs; `onStreamReset` wired from the main job; `outputShapeOverride` passed by the eval harness.
- **Interfaces:** `server/src/analyzer/stage2-output-shape.ts` (new): `export interface Stage2ShapeLatch` (opaque to callers); `export function createStage2ShapeLatch(): Stage2ShapeLatch`; `export async function resolveStage2Shape(knob: string, language: string | undefined, structureEnabled: boolean, latch: Stage2ShapeLatch): Promise<'full' | 'units' | 'shadow'>` (applies the five gate conditions in the order listed, logs each skip reason once per latch, reads `readPrompt('prompt.sentenceAttribution')` at most once per latch and never when the knob is `full`). `attributeChapterStage2` gains `stage2ShapeLatch?: Stage2ShapeLatch`, `onStreamReset?: () => void` and `outputShapeOverride?: 'full'`; `attributeChapterStage2` reads `analyzer.structure.enabled` once per call and passes that one value to the gate and to its own engine branch (today's read at `analysis.ts:3841` becomes that variable).
- **Files:** `server/src/config/registry.ts` (after `:212-221`); `server/.env.example` (by `npm run config:sync`); `docs/wiki/Advanced-Settings.md` (a row in section 2, `:130`; count at `:14`, 115 to 116); `server/src/analyzer/stage2-output-shape.ts` (new); `server/src/routes/analysis.ts` (`attributeChapterStage2` options `:3669-3732`, `callForBody` `:3760-3790`, latch creation beside `:6259` and `:10119`, passed at `:8173` and `:10760`, the main job's `onStreamReset` beside its section reset `:8191-8197`); `server/src/analyzer/attribution-eval/run-eval.ts` (`:217`); tests: `server/src/analyzer/stage2-output-shape.test.ts` (new), `server/src/routes/analysis.stage2-units.test.ts` (new), `server/src/config/registry.test.ts`.
- **Acceptance** (the route test drives the real `attributeChapterStage2` on parsed Coalfall Chapter One, `stageCall.language: 'en'`, the committed roster, structure engine on unless a case says otherwise, with a test-double analyzer):
  - Knob `compact`, good units reply: the result's texts are body slices, the full-text method is never called, no `fallback` line.
  - Knob `compact`, the units call's `StageCall.inputBody` equals `renderUnitLines(subBody, units)`.
  - Knob `compact`, a reply missing its last entry: exactly one full-text call for the same span with the full-text prompt, its result returned, one `fallback reason=length-mismatch` line, and `onStreamReset` called once, before the full-text call starts.
  - Knob `compact`, `analyzer.structure.enabled` off: full-text call, one `skipped: analyzer.structure.enabled is off` line across two chapters sharing a latch; the result equals the knob-`full` result with the engine off (the narrator default runs on full-text sentences as today).
  - A config read that flips `analyzer.structure.enabled` between its first and second read within one call (a mocked `configValue`) still yields a consistent call: units with the engine branch, or full text with the narrator default, never units with the narrator default; `configValue('analyzer.structure.enabled')` is read exactly once per call.
  - `outputShapeOverride: 'full'` with the knob at `compact`: the units method is never called and no skip line is logged.
  - Knob `compact`, `AnalyzerInvalidOutputError` from the units call: one full-text call, as above.
  - Knob `compact`, `AnalyzerTruncatedError` from the units call: it reaches the chunker's re-split and no full-text fallback is made for that span (invariant 9).
  - Knob `compact`, a test double with no units method: full-text call, no error.
  - Knob `compact`, `language: 'ru'` on `gemini`: full-text call, one `skipped: language=ru` line across two chapters sharing a latch.
  - Knob `compact`, `prompt.sentenceAttribution` forked, two chapters sharing one latch: the units method is never called and the fork skip line is logged exactly once.
  - Knob `full`: the units method is never called, `readPrompt` is not called by the gate, and the prompt, handoff key and returned sentences equal a snapshot taken before this task's change (invariant 2).
  - A knob change between two calls of one chapter applies to the second call.
  - The registry entry's options are exactly `['full', 'compact']` and its default `full`; `server/src/config/registry-knob-read.guard.test.ts` passes.
  - Mutations: return the rebuilt sentences when `ok` is false; catch `AnalyzerTruncatedError` in the fallback branch; read the knob once per job; drop the language gate's `UNIT_LANGUAGES` condition; drop the structure-engine condition; read the structure knob a second time for the engine branch; run the fork check when the knob is `full`; skip the `onStreamReset` call; pass `subBody` as `inputBody`.
  - `npm --prefix server run test -- src/analyzer/stage2-output-shape.test.ts src/routes/analysis.stage2-units.test.ts src/analyzer/attribution-eval src/config` passes; `npm run config:check` and `npm run test:hooks` pass; `npm run typecheck` passes.
- **Not in scope:** `shadow`; chunk-budget changes; any change to `runStage2ChapterChunked` or the coverage guard; the frontend; the default.

### Task 9. Duplicated-block refrain fix, and the structure-engine and guard regression on units output

*Benefit (technical):* a chapter that repeats a passage stops failing the guard on every retry, in either shape; and the downstream jobs (J7, J9, J10) are shown unaffected on English, with the coverage guard on.

The existing structure fixture switches the guard off for the whole file (`server/src/routes/analysis.structure-fixture.test.ts:152-158`, `STAGE2_COVERAGE_RETRIES=0`), so this task adds its own.

- **What:** in `findDuplicatedBlock` (`server/src/analyzer/stage2-coverage.ts:267-298`), a repeated sentence counts toward a run only when the output so far holds its `words()` key more times than the body's `words()` stream holds that word sequence (it needs the body, which `validateStage2Coverage` already has at `:354`); then the regression tests.
- **Files:** `server/src/analyzer/stage2-coverage.ts`; `server/src/analyzer/stage2-coverage.test.ts`; `server/src/routes/analysis.stage2-units.structure.test.ts` (new; guard on at its default retries; `STRUCTURE_ENGINE` on; `ATTRIBUTION_ESCALATION=off`).
- **Acceptance:**
  - Refrain: a synthetic body whose own text repeats a block of 5 sentences (each over 8 characters) gets no `duplicatedBlock` when the sentences are that body's own (full or units); the same body with the block written once more in the output than in the body still gets one. Every existing `stage2-coverage.test.ts` case stays green untouched.
  - Full run: Coalfall Chapter One through the full-text path with `coalfall-ch1.full.json`, after changing the speaker of the sentence `"Leave it,"` to `wren`, leaves that sentence with `characterId: 'wren'` and decision reason `tag-keep-flag:wren-vs-oduvan` (from `onStages`; a tag no longer replaces a cast member, #6492).
  - Units run: the same wrong-speaker attribution mapped onto units (`mapFullSpeakersOntoUnits`) through the knob at `compact` is accepted (no `fallback` line), and the `"Leave it,"` unit's sentence carries the same `characterId` and reason; the final speaker of every word token equals the full run's; scene-break flags agree with the full run on every word.
  - Scene break: a synthetic body with an interior `* * *` paragraph, through the full-text path and through units at `compact`, gives the named sentence that follows it `sceneBreakBefore: true` in both runs (the `* * *` paragraph yields no unit).
  - The returned coverage verdict for the units run has ratio 1.00 and `endingPresent: true` (invariant 7: the guard saw the units sentences).
  - No stored sentence text contains `[`.
  - Mutations: skip `runStructureEngine` when the result came from units (the named-sentence assertions go red); drop the body-count condition from `findDuplicatedBlock` (the refrain case goes red).
  - `npm --prefix server run test -- src/analyzer/stage2-coverage.test.ts src/routes/analysis.stage2-units.structure.test.ts` passes.
- **Not in scope:** the existing structure-fixture test; the narrator default, which does not run with the engine on (its engine-off case is in task 8). A word that disagrees because of the fixture's own segmentation is reported, not fixed by editing the fixture; a real defect in tasks 3 to 8 is reported and fixed by a separately dispatched agent.

### Task 10. `StageCall.onUsage`

*Benefit (technical):* output tokens become a measured figure on the Gemini, OpenAI-compatible and Ollama transports (the three a stage-2 call can use), which the shadow record and the on-box rows need.

- **What:** (a) the Ollama transport reports `usage` (finding 11): `inputTokens` from `prompt_eval_count` and `outputTokens` from `eval_count` of the final `done` line, on all three returns (`ollama-transport.ts:526`, `:538`, `:621`), only when the line carried the count; never `reasoningTokens` (Ollama's `eval_count` already includes thinking tokens, and a reported `reasoningTokens` would change `hasReasoningEvidence`, `finish.ts:14-16`). (b) an optional `onUsage` callback on `StageCall`, fired by `StageRunner.send` once per transport call, before `mapFinish` (so a truncated call still reports), with the transport result's `usage` (possibly `undefined`) and the kind, model and reasoning level the runner already holds there (`this.transport.kind`, `this.transport.model`, `settings.reasoning`, `stage-runner.ts:284-300`).
- **Interfaces:** `onUsage?: (report: { usage: TransportUsage | undefined; kind: TransportKind; model: string; reasoningLevel?: ReasoningLevel }) => void` (`TransportUsage`, today at `server/src/analyzer/runner/transport.ts:94-98`, moves to a new leaf module `server/src/analyzer/runner/transport-usage.ts` with no imports, which `transport.ts` re-exports and `types.ts` imports; `types.ts` must not import `transport.ts`, which already imports `StageCall` from it at `:7`; `TransportKind`, `server/src/analyzer/errors.ts:9`; `ReasoningLevel`, `server/src/analyzer/reasoning-level.ts:5`).
- **Files:** `server/src/analyzer/transports/ollama-transport.ts` (`:444-480`, the three returns); `server/src/analyzer/transports/ollama-transport.test.ts`; `server/src/analyzer/types.ts` (beside `onEvalTiming`, `:36`); `server/src/analyzer/runner/transport-usage.ts` (new); `server/src/analyzer/runner/transport.ts` (`:94-98`, re-export); `server/src/analyzer/runner/stage-runner.ts` (`send`, `:258-304`); `server/src/analyzer/runner/stage-runner.request-controls.test.ts` or a new sibling `stage-runner.on-usage.test.ts`.
- **Acceptance:**
  - Ollama, one test per return: an empty-text stream ending `done_reason: 'length'` with counts, a `length` stream with text, and a clean `stop` stream each return `usage: { inputTokens, outputTokens }` equal to the done line's `prompt_eval_count` / `eval_count`, with no `reasoningTokens`; a stream whose done line has no counts returns no `usage`. The two existing whole-result `toEqual` assertions (`ollama-transport.test.ts:82`, `:97`) gain `usage` where their fixture carries counts: an intended shape change, said so in the commit.
  - An Ollama stream with thinking chunks and counts still yields the same `reasoningSeen` and the same `mapFinish` outcome as before (`ollama-transport-overflow.test.ts` green untouched).
  - A `runStage` call whose first reply fails validation and second passes fires `onUsage` twice, each with that transport result's own `usage` and the transport's `kind`, `model` and the settings' `reasoningLevel`.
  - A transport result with `finish: 'length'` fires `onUsage` once and then throws `AnalyzerTruncatedError`.
  - A `StageCall` without `onUsage` behaves as today (existing runner tests green untouched).
  - Mutations: fire after `mapFinish`; fire once per `runStage` instead of per send; set Ollama's `usage` on the `stop` return only (the two `length` cases go red); set `reasoningTokens` from `eval_count` (the no-`reasoningTokens` assertion goes red).
  - `npm --prefix server run test -- src/analyzer/runner src/analyzer/transports` passes; `npm run typecheck` passes; `npm run check:cycles` passes with `server/madge-cycles-allowlist.json` unchanged.
- **Not in scope:** surfacing tokens in the UI or the analysis log.

### Task 11. Shadow mode and the comparison

*Benefit (technical):* turns every offline figure into a measurement on the operator's own books before anything changes for them.

- **What:** add `shadow` to the knob's options (and its wiki row; no count change); the shadow branch at the seam: the units call, fullA and fullB, the units call and fullB each with their own `onChunk`; `stage2ControlHandoffKey`; `StageCall.stage2Control?: true` and its read in `TransportAnalyzer.runStage2Chapter`; `compareUnitsWithFull`, which composes task 4's pure parts; the exported `ShadowRecord` type and zod schema; the record path helper; one record per call, written in a `finally`; one summary line per chapter in the analysis log.
- **Interfaces:** `stage2-units.ts`: `export function compareUnitsWithFull(body: string, units: Stage2Unit[], rebuilt: { sentences: SentenceOutput[]; splits: number; serverStampedEmotions: number } | null, reply: Stage2UnitsOutput | null, echoClasses: Array<'own' | 'neighbour' | 'stray'> | null, fullA: SentenceOutput[] | null, fullB: SentenceOutput[] | null): { unitsVsFullA: ReturnType<typeof compareSpeakerMaps> | null; fullBVsFullA: ReturnType<typeof compareSpeakerMaps> | null; shRun: ShiftRun | null; shRunClasses: Array<'shift' | 'speech-only'> | null; controlShRun: ShiftRun | null; splits: number | null; serverStampedEmotions: number | null; mixedUnits: number | null }` (`unitsVsFullA` only for an accepted reply; `shRun` whenever a reply parsed and fullA returned; `shRunClasses` only when accepted, one per run in `shRun.runs`; `fullBVsFullA` and `controlShRun` whenever both full calls returned). `export const shadowRecordSchema` (zod) and `export type ShadowRecord = z.infer<typeof shadowRecordSchema>`, with the fields of "Shadow mode", `unitCount` included. `protocol.ts`: `export function stage2ControlHandoffKey(chapterId: number, seq?: number): HandoffKey` returning `f2-ch{n}` or `f2-ch{n}-c{seq}` (both forms added to the `HandoffKey` union, `:35-45`); `export function shadowRecordPath(manuscriptId: string, key: HandoffKey): string`.
- **Files:** `server/src/config/registry.ts` (the task 8 entry); `server/src/config/registry.test.ts`; `server/.env.example` (by `config:sync`); `docs/wiki/Advanced-Settings.md` (the row's options); `server/src/routes/analysis.ts` (`callForBody`); `server/src/analyzer/stage2-units.ts`; `server/src/handoff/protocol.ts` (beside `:76-80`); `server/src/analyzer/types.ts` (beside `stage2CallSeq`, `:50`); `server/src/analyzer/runner/transport-analyzer.ts` (`:51-56`); tests: `server/src/analyzer/runner/transport-analyzer.units.test.ts` (task 6's), `server/src/analyzer/stage2-units.compare.test.ts`, `server/src/routes/analysis.stage2-units.test.ts`, `server/src/handoff/protocol.test.ts`.
- **Acceptance:**
  - On Coalfall, a units reply mapped from the full fixture gives `unitsVsFullA.agreeingChars === unitsVsFullA.comparedChars`, `unlocatedChars` 0 on both sides, and `shRun.shifted: false`.
  - Changing one unit's speaker lowers `unitsVsFullA.agreeingChars` by exactly that unit's non-whitespace character count (tags excluded).
  - A units reply equal to the mapped one with a 10-unit run shifted by +1 gives `shRun.shifted: true`, `offset: 1` and `atUnit` inside the run, **with no strong evidence unit inside the run** (SH-RUN sees what EV-RUN cannot); a reply with 2 isolated wrong speakers (not a run) gives `shifted: false`.
  - An accepted reply whose tagged `[excited]` unit got no `emotion` counts 1 in `serverStampedEmotions` and agrees on emotion with a full reply that gave `excited`.
  - A unit whose characters the full reply gives to two speakers counts once in `mixedUnits`.
  - SH-RUN class: a run holding a run-extending narration or tag unit, or one whose echo is `neighbour`, is `shift`; a run whose run-extending units are all speech with `own` echoes is `speech-only`. A reply with a long speech-only run and, later, a shorter real shift run (3 units, one of them narration) gives `shRunClasses` `['speech-only', 'shift']`: the shift run is counted although it is not the longest.
  - Control: fullB identical to fullA gives `fullBVsFullA.agreeingChars === comparedChars` and `controlShRun.shifted: false`; fullB with one unit's speaker changed lowers it by that unit's character count.
  - Tags in the full-text sentence text: a full reply whose sentence text keeps `[excited]` locates with `unlocatedChars` 0 (tags are cut before locating).
  - In `shadow`, the route returns fullA's result even when the units reply is valid and different and fullB differs.
  - In `shadow`, the units call is made with `stage2UnitsHandoffKey`, fullA without `stage2Control` and fullB with `stage2Control: true`, all with the same `n` and `seq` (route test); `TransportAnalyzer.runStage2Chapter` with `stage2Control: true` sends key `f2-ch{n}[-c{seq}]`, and without it today's key (transport test); fullA's and fullB's prompts are byte-identical.
  - In `shadow`, the units call's and fullB's `onChunk` forward nothing to the job: the counter and the byte mark are driven only by fullA.
  - In `shadow`, a units call or fullB that throws anything, truncation included, is recorded with the error class and never fails or re-splits the chapter; only fullA's errors propagate. When fullA throws, the record is still written (the `finally`) with fullA's error class, and the error propagates.
  - The record is written at `shadowRecordPath(m, stage2UnitsHandoffKey(n, seq))`, parses under `shadowRecordSchema`, and holds every field of "Shadow mode": `unitCount`, verdict and detail, fullA's and fullB's outcomes, the runner-retry flag (two `onUsage` fires on the units call), `unitsVsFullA`, `fullBVsFullA`, `evRun`, the `echo` counts, `shRun`, `shRunClasses`, `controlShRun`, splits, `mixedUnits`, each call's start and end time and every `onUsage` report with its kind, model and reasoning level.
  - With the knob at `shadow` and `language: 'ru'` on `gemini`, no units call and no record are made.
  - Neither `shadowRecordPath` output nor `outboxPath(m, stage2ControlHandoffKey(3))` (ends in `-stagef2-ch3.json`) matches `/stage2.*-ch\d+\.json$/`, `/stage2.*\.json$/` or `REPLY_NAME` (`stage2-compact-replay.ts:31`).
  - The registry entry's options are exactly `['full', 'shadow', 'compact']` (`registry.test.ts`).
  - Mutations: return the units result in shadow; let a shadow units error propagate; compute agreement per sentence instead of per character; compute `shRun` from U4's evidence instead of the full reply; give the shadow units call or fullB the job's `onChunk` unchanged; return fullB's result; write the record outside the `finally` (the fullA-throws case goes red); classify every flagged run as `shift` (the speech-only case goes red); classify only the longest run (the hidden-shift case goes red); ignore `stage2Control` in the transport analyzer (the key case goes red); locate full sentences without cutting their tags.
  - `npm --prefix server run test -- src/analyzer/stage2-units.compare.test.ts src/routes/analysis.stage2-units.test.ts src/handoff src/config` passes; `npm run config:check` and `npm run test:hooks` pass.
- **Not in scope:** a UI for the records; aggregating records across runs (task 12); recalibrating `EV_RUN_LENGTH` or `SH_RUN_LENGTH`; making fullB in `compact`.

### Task 12. Aggregation script

*Benefit (technical):* every go-bar figure comes from committed, tested code, so the on-box result is reproducible and reviewable rather than a throwaway calculation.

- **What:** a pure aggregation module and a CLI beside PR A's replay (`server/src/analyzer/stage2-compact-replay.ts`, `server/scripts/stage2-compact-replay.ts`), with its own shadow-record reader (it does not reuse `readHandoffCalls`, whose `REPLY_NAME` does not see these files).
- **Interfaces:** `server/src/analyzer/stage2-units-aggregate.ts`: `export function readShadowRecords(dirOrDirs: string | string[]): { records: ShadowRecord[]; files: string[]; invalid: string[]; duplicates: string[] }` (every `*.shadow.json` of one run directory or of several, pooled, each parsed with `shadowRecordSchema`; a file that fails is listed, never guessed at; a record already read, same three `calls.*.startedAt` stamps or same bytes, is dropped and listed in `duplicates`); `export function aggregateShadowRecords(records: ShadowRecord[]): { verdict: 'pass' | 'fail' | 'insufficient'; callsAttempted: number; rejectRate: number; rejectsByReason: Record<string, number>; unitsDisagreement: number; controlDisagreement: number; comparedChars: number; unlocatedChars: { units: number; control: number }; excludedFromBar2: string[]; emotionDisagreement: { units: number; control: number }; shiftAccepted: Array<{ key: string; atUnit: number; offset: 1 | -1 }>; speechOnlyAccepted: number; controlShRunRate: number; tokenRatio: number | null; excludedFromTokens: string[]; callsWithoutUsage: string[]; reasoningTokensSeen: string[]; mixedUnits: number; splits: number }` (every figure and the four bars as defined in "Rollout"; `insufficient` below the minimum sample); `export function checkRunCalls(inboxDir: string, runStart: Date, chapterIds: number[], mode: 'full' | 'shadow'): { pass: boolean; perChapter: Record<number, { stage2: number; stagec2: number; stagef2: number }> }`. CLI: `server/scripts/stage2-units-aggregate.ts` with `--shadow <dir>`, repeatable once per run directory (aggregate; `parseAggregateArgs`) or `--check-calls <inboxDir> --chapters <ids> --run-start <iso> [--mode shadow]`, printing one report.
- **Files:** the two above; `server/src/analyzer/stage2-units-aggregate.test.ts` (new).
- **Acceptance:**
  - Hand-built records (no book text): the reject rate counts U-rule rejects (U5's `shifted` and `echo-mismatch` included), `AnalyzerInvalidOutputError` and `AnalyzerTruncatedError` over gate-passing calls; bar 2 compares pooled units-vs-fullA with pooled fullB-vs-fullA plus 0.5 points; a record whose fullB threw, or with more than 10% unlocated characters on either side of either comparison, is left out of both pools and listed in `excludedFromBar2`; `shiftAccepted` lists every `shift` run of accepted replies, including one that is not the record's longest, and `speech-only` runs are counted, not failed.
  - Tokens: the ratio uses `outputTokens` only, adds fullA's tokens for a non-accepted call only, both transport calls of a retried units attempt, and never fullB's; a call that threw before returning a transport result is left out and listed in `excludedFromTokens`, and more than 5% of units-attempted calls so excluded gives `insufficient`; the ratio is `null` (listed in `callsWithoutUsage`) only when a returned result lacks `outputTokens`, and a null ratio gives `insufficient`, never `pass`; a report with `reasoningTokens` > 0 is listed in `reasoningTokensSeen`.
  - Minimum sample: 99 attempted calls, or 199,999 compared characters, gives `insufficient` whatever the bars say; 100 and 200,000 can pass.
  - `readShadowRecords` on a temp directory lists a malformed record in `invalid`.
  - `checkRunCalls` on a temp directory: a chapter whose only stage-2 file is older than `runStart` fails; in `shadow`, a chapter with a fresh `stage2` file but no fresh `stagef2` file fails; one fresh `stage2`, `stagec2` and `stagef2` per chapter passes.
  - Mutations: count only U-rule rejects in the reject rate; include fullB's tokens; drop the minimum-sample check; let a null token ratio pass; keep a fullB-threw record in the units pool; compare bar 2 against 0 instead of the control; gate on `speech-only` flags.
  - `npm --prefix server run test -- src/analyzer/stage2-units-aggregate.test.ts` passes; `npm run typecheck` passes.
- **Not in scope:** reading any real book data in a test; a UI.

### Task 13. Docs and bookkeeping, including the on-box rows

*Benefit (user):* the operator can find the switch, and the owed acceptance is recorded where it will be run.

- **What:** two on-box register rows and their run sheet; the live view rows; the two release-notes entries; the INDEX entry. (The wiki row landed with the knob in tasks 8 and 11.)
- **Files:** `docs/testing/onbox-acceptance-register.md` (a Group B row from that group's `next-id` marker, and a Group E row from its marker, both markers bumped, the "At a glance" counts and owed total updated); `docs/testing/2366-stage2-units-onbox-acceptance.md` (new run sheet); `docs/testing/onbox-acceptance-register-live-view.html` (rows by hand, figures by `npm run register:build`); `docs/release-notes-next.md`; `RELEASE_NOTES.md`; `docs/features/INDEX.md` (plan 298's line updated to the units shape).
- **Acceptance:**
  - `npm run check:onbox-register`, `npm run register:build`, `npm run config:check` and `npm run check:plan-numbers` pass.
  - Each row uses the register's current row shape (**Owed**, **Setup**, **Criteria**) with the text under "On-box acceptance" below.
  - The run sheet carries, as numbered steps, everything in "Rollout" step 2: a copy of the book for every measured run; reasoning off; the schema probe per engine first; the `POST /api/manuscripts/:id/analysis/chapters` request naming only the measured chapters, never `fresh: true`, with the SSE stream held open (`curl -N`) to the terminal event and `stage1_shrink_refused` voiding the run; `checkRunCalls --chapters` on the live inbox before copying anything; copying `server/handoff/inbox/` and `outbox/` out after each run; deleting every `*.shadow.json` between runs; clearing the handoff directory before the forked-prompt, language and structure-engine-off checks; the minimum sample. There is no separate control run: fullB is the control.
  - For each go bar, the run sheet names the aggregation script output field (task 12) that supplies it and repeats its definition from "Rollout".
  - Row IDs are read from the markers at commit time, not copied from this plan.
- **Not in scope:** publishing the live view to its artifact URL (the shipping thread does that, with `--against-published`); running either row; `npm run wiki:sync`.

### Task 14. Numbered tuples: schemas, prompt and rebuild

*Benefit (user):* a units reply no longer fails because the model lost count, so the faster shape is actually used.

One task, one commit: the schema, the prompt and the rebuild are only correct together.

- **Files:**
  - `server/src/handoff/schemas.ts` (`stage2UnitsSchema`, `stage2UnitsGrammarSchema`); `skills/audiobook-sentence-attribution-units.md`; `server/src/routes/analysis.ts` (`STAGE2_UNITS_CLOSING`, `runShadowCall`, the `rehydrateUnitsStage2` call sites); `server/src/analyzer/stage2-units.ts`; `server/src/analyzer/stage2-units-aggregate.ts` (`U_RULE_REASONS`).
  - Tests: `stage2-units.test.ts`, `stage2-units.compare.test.ts`, `stage2-units-aggregate.test.ts`, `sentence-progress.test.ts`, `fallback.test.ts` (types a reply as `[string, string]` at `:401`), `runner/stage2-units-skill.test.ts` (pins the old prompt sentences), `runner/schema-adapters.test.ts` (the Gemini adapter cases at `:57`, which must still pass), `runner/transport-analyzer.units.test.ts` (holds an old-shape reply), all under `server/src/analyzer/`; `server/src/handoff/schemas.test.ts` (the draft-07 shape case at `:546`); `server/src/routes/analysis.stage2-units*.test.ts`.
- **Interfaces:**
  - `stage2UnitsSchema`: `u` is an array of `z.tuple([z.number().int(), z.string(), z.string(), stage2UnitsExtrasSchema.optional()])`.
  - `stage2UnitsGrammarSchema`: `u` is an array of `z.array(z.union([z.number().int(), z.string(), stage2UnitsExtrasSchema])).min(3).max(4)`.
  - New in `stage2-units.ts`: `export function orderUnitEntries(unitCount: number, reply: Stage2UnitsOutput): { ok: true; entries: Stage2UnitsOutput['u'] } | { ok: false; detail: string }`. On `ok`, `entries[i][0] === i + 1`. It never mutates `reply`.
  - `rehydrateUnitsStage2(body, chapterId, units, reply, rosterIds: ReadonlySet<string>)` calls `orderUnitEntries` itself, so no caller has to order first. `rosterIds` includes `narrator`.
  - `compareUnitsWithFull` takes the ordered `entries` (or null) in place of `reply`. `runShadowCall` calls `orderUnitEntries` for it and for `classifyEchoes`, null on failure, so `shRun` is null when U1 failed (N9).
  - `UnitsRejectReason` gains `'unit-numbers'` and `'unknown-speaker'` and loses `'length-mismatch'`. `U_RULE_REASONS` holds all three. The accepted result and the shadow record carry `unknownSpeakers: number` (optional in the schema, so old records parse).
- **Positional readers to change.** Every index moves by one: `n` 0, `w` 1, `who` 2, `extras` 3. A stale `([, who]) =>` still compiles and reads the echo as the speaker, so check each one. An entry's place in the array no longer names its unit until `orderUnitEntries` has run. They are in `rehydrateUnitsStage2`, `compareUnitsWithFull` and `runShadowCall`.
- **Prompt:** the skill's example, its "carries no id and no line number" sentence, the tuple definition, the element numbering and the "Common pitfalls" count advice all describe `[n, w, who, extras?]`; `n` is "the line's number, exactly as shown". `STAGE2_UNITS_CLOSING` shows `{"u":[[n,w,who],…]}`. The sections shared with the full skill stay word for word (invariant 10).
- **Tests (each fails before the change):**
  - `orderUnitEntries`: 1..N in order is ok; the same entries shuffled return in order; one missing, one repeated, `0`, and `N + 1` each fail with a detail naming the number; an empty reply for N > 0 fails; seven missing numbers list five.
  - `rehydrateUnitsStage2` on Coalfall: a shuffled complete reply rebuilds the same sentences as the ordered one; dropping an entry and repeating another (length still N) is rejected `unit-numbers` with `evRun` null; one id outside the roster is accepted with `unknownSpeakers` 1, and one more than the limit, counting `split.who`, is rejected `unknown-speaker`; a reply whose speakers and echoes moved by one line under correct numbers is still rejected.
  - Schemas: `[1,"a","b"]` and `[1,"a","b",{"e":"sad"}]` parse; `["1","a","b"]`, `[1.5,"a","b"]`, `["a","b"]` and `[1,"a","b","e"]` do not. The Gemini adapter still drops nothing from the grammar schema, integer included.
  - The skill's JSON example parses under `stage2UnitsSchema` and its numbers are 1..5.
  - `countStreamedSentences('{"u":[[1,"Leave","oduvan"],[2,"said"')` is 2.
  - The seam: `compact` with a reply missing one number falls back once and logs `fallback reason=unit-numbers`; the same for `unknown-speaker`; `shadow` with a reply missing one number writes a record whose `verdict` is `unit-numbers` and whose `shRun` is null.
  - Aggregation: records with each of the three reasons count in `rejectRate`, and a saved record without `unknownSpeakers` still parses. `unknownSpeakers` is printed in total and for each call that has any.
  - The full-text prompt snapshots (invariant 2) pass untouched.
- **Mutations:** skip the sort; accept a repeated number; compare lengths only; drop `length-mismatch` from `U_RULE_REASONS`; pass unordered entries to `compareUnitsWithFull`; read `who` from index 1; skip the roster check on `split.who`.
- **Verify:** `npm --prefix server run test -- src/analyzer/stage2-units src/analyzer/sentence-progress.test.ts src/analyzer/fallback.test.ts src/analyzer/runner src/handoff/schemas.test.ts src/routes/analysis.stage2-units`, then `npm run typecheck`.

### Task 15. The echo accepts a cut contraction and the unit's own tag

*Benefit (user):* a chunk is not redone the slow way because the model wrote "it" for "it's".

- **Files:** `server/src/analyzer/stage2-units.ts` (`classifyEchoes`); `server/src/analyzer/stage2-units.test.ts`.
- **Interface:** `classifyEchoes(body, units, echoes)` keeps its signature. `normaliseEcho` does not change.
- **Tests (each fails before the change, except the guards):**
  - `it` and `It` for a unit starting `“It’s`, and `skulduggery` for `Skulduggery's`, are `own`.
  - `[excited]` and `“[excited]` for a unit starting `“[excited] Oh` are `own`.
  - Guard: `[sighs]` for a unit starting `[excited]` is `stray`; so is a tag echo for a unit with no tag.
  - Guard: `its` for `it's`, and an empty echo, are `stray`.
  - Guard: an echo of the next unit's first word is still `neighbour`.
  - `it` for a unit starting `It's` whose next unit starts `It` is `own` (the documented limit).
  - A 40-unit reply with 5 cut contractions is accepted by `rehydrateUnitsStage2`; the same reply with 5 unrelated words is rejected `echo-mismatch`.
- **Mutations:** accept any prefix; accept any tag; test `neighbour` first.
- **Verify:** `npm --prefix server run test -- src/analyzer/stage2-units.test.ts`.

### Task 16. The units prompt lists the characters this text names most, first

*Reversed on 2026-12-26 (#6294): the units prompt keeps the cast order. The task is kept as the record of what was built.*

*Benefit (user):* a minor character no longer takes over a main character's lines because of where they sit in the cast list.

- **Files:** `server/src/analyzer/stage2-units.ts` and its test; `server/src/routes/analysis.ts` (`buildStage2ChapterInbox`, `buildStage2ChunkInbox`, units branch only); `server/src/routes/analysis.stage2-units-prompt.test.ts`.
- **Interface:** `export function orderRosterByMentions<T extends RosterEntry>(roster: readonly T[], text: string, conventions: LanguageConventions): T[]`. Pure; returns a new array. `text` is the call's own body (the section, for a chunk). It counts through `buildNameIndex` and `nameStemmer`; units run on English only, so the CJK branch is not needed. Its word split keeps apostrophes inside a word (`O'Brien`), a name of one or two letters counts where it is capitalised, an article (`The Captain`) does not count, and neither do the lowercase words of a multi-word name (`Lady with the Dog`).
- **Tests:** a character named three times comes before one named once; a one-word mention of a two-word name counts; an alias counts; a name inside a longer word does not (`Ann` in `Anniversary`); a name two entries share counts for neither; ties and unnamed characters keep their order; `narrator` is first even when never named. The units prompt for a chunk is ordered by that chunk's text. The full-text prompt keeps the original order (snapshots untouched).
- **Mutations:** sort the full-text prompt too; count over the whole chapter for a chunk; count full names only.
- **Verify:** `npm --prefix server run test -- src/analyzer/stage2-units.test.ts src/routes/analysis.stage2-units-prompt.test.ts`.

### Task 17. Bar 5: record a lost speaker

*Benefit (user):* the faster shape cannot become the default while it hands one character's part to another.

- **Files:** `server/src/analyzer/stage2-units.ts` (`compareUnitsWithFull`, `shadowRecordSchema`); `server/src/analyzer/stage2-units-aggregate.ts`; their tests; `runShadowCall`.
- **Interface:** `compareUnitsWithFull` also returns `lostSpeakers: Array<{ id: string; units: number[]; given: Record<string, number>; givenUnits: Record<string, number[]> }> | null`, null unless the reply was accepted and both full calls returned. The schema field is optional, so old records parse. Ids are compared through `normaliseSpeakerId`.
- **Aggregation:** prints one case per lost character and other speaker, with its call, unit numbers and one speaker per answer, in random order, not labelled; which was which goes to a separate key file beside the report. Any case makes the verdict "needs reading", never "go"; the run sheet records what the reader decided. An accepted record with a failed full-text call makes the verdict `insufficient` (unless a bar already makes it `fail`).
- **Tests:** an id both full replies give to three units and the units reply gives to none is recorded with its unit numbers; two units is not; three units where fullA and fullB disagree is not; exactly half kept is not; `narrator` never is; a rejected reply gives null; one case turns a "go" into "needs reading"; the seam in `shadow` writes `lostSpeakers` into the record.
- **Mutations:** use fullA alone; drop the three-unit floor; let "go" through with a case present.
- **Verify:** `npm --prefix server run test -- src/analyzer/stage2-units src/routes/analysis.stage2-units`.

### Task 18. Record the failed run and re-open the rows for the new shape

*Benefit (technical):* the next on-box run starts from what was measured, and nobody re-runs the old shape.

- **Files:** `docs/testing/2366-stage2-units-onbox-acceptance.md` (the 2026-12-23/24 results, then the re-measurement steps above, the new reject reasons and bar 5); `docs/testing/onbox-acceptance-register.md` and its live view (rows B112 (since removed from the register) and E125 (since removed from the register) stay owed, their text updated); `docs/superpowers/specs/2026-12-11-stage2-numbered-units-design.md` (a note at the top that the shape changed, pointing here); `docs/release-notes-next.md`, `RELEASE_NOTES.md`; `docs/features/INDEX.md`.
- **Verify:** `npm run register:build`, `npm run check:onbox-register`, `npm run check:plan-numbers`.
- **Not in scope:** running the rows; publishing the live view.

## Test plan

### Automated coverage

Listed per task. All are Vitest server tests in the main battery, plus `npm run test:hooks` for the knob's wiki row. No model, sidecar or network. No frontend behaviour changes beyond a registry-rendered settings row, so no Playwright spec is owed.

### Manual acceptance walkthrough

Steps 2 to 4 need a real model, so they belong to the Group B row.

1. Advanced settings → "Analyzer chunking & truncation guards": the "Stage-2 output shape" row shows `compact`.
2. Set it to `compact` and analyse the Coalfall sample book on the local analyzer. The "Attributed ~N" counter moves during each chapter; the log shows no `fallback` line for a clean run.
3. The manuscript view's sentence rows, speakers and scene breaks look as they do after a `full` run, and no sentence shows a `[tag]`.
4. Set the knob to `full` and re-analyse one chapter: the log shows no `stage2-units` line.

### On-box acceptance (owed; the rows are added by task 13)

Neither row can be run by an agent task: each needs a real model. Both were discharged on 2026-12-29 and removed from the register (outcomes in the run sheet). They were written for English only. Every step follows "Rollout" step 2 (copy of the book, reasoning off, fresh-call request, `checkRunCalls`, copy-out, shadow-record clearing); every figure comes from the task 12 script.

**Group B row (local analyzer, no TTS sidecar).** *Stage-2 numbered units on a real local model (#2366).*
Owed:
- Schema probe: one `shadow` call on Ollama and on the OpenAI-compatible endpoint (structured output on, then off); each request accepted with `stage2UnitsGrammarSchema`, each reply parsed under `stage2UnitsSchema` with exactly N entries, and whether it came back minified recorded.
- `shadow` on chapters of two English books (copies) and on *The Coalfall Commission*, until the minimum sample is reached. Record from the shadow records: reject rate and reasons, runner retries, units-vs-fullA and fullB-vs-fullA speaker and emotion disagreement, `unlocatedChars` and excluded records, `serverStampedEmotions`, SH-RUN flags by class (`shift` / `speech-only`) with run position, the `controlShRun` rate, `evRun`, echo counts, splits used, mixed units, the token ratio (reasoning off), and wall clock.
- `compact` on the same chapters. Record wall clock per chapter, the count of `fallback` lines, and the narrator share against the `full` run. Run the walkthrough's steps 2 to 4.
- Endpoint leg: `shadow` then `compact` on one English chapter through an OpenAI-compatible endpoint (llama-swap or llama.cpp), structured output on and off.
- Gate legs, each after clearing the handoff directory: with the knob at `compact`, a Russian chapter logs `skipped: language=ru engine=local` once and writes no `stagec2-ch*` file; with `prompt.sentenceAttribution` forked, the fork skip line appears once and no `stagec2-ch*` file is written; with `analyzer.structure.enabled` off, `skipped: analyzer.structure.enabled is off` appears once and no `stagec2-ch*` file is written.
- Pass (the go bars, as defined in "Rollout"; the script's verdict is not `insufficient`): reject rate ≤ 5%; pooled units-vs-fullA disagreement ≤ pooled fullB-vs-fullA + 0.5 points; zero `shift` runs in accepted replies (every run, not only the longest); no stored sentence carries a `[tag]`; pooled output-token ratio ≤ 0.40 with reasoning off, fallbacks and rejects included. Wall clock and with-reasoning figures are reported, not bars.
Setup: the eGPU box, local analyzer at its usual context size (model recorded), structure engine on, `allowCloudFallback` off, two English books the operator owns. Criteria: this plan, "Shadow mode" and "Rollout"; run sheet `docs/testing/2366-stage2-units-onbox-acceptance.md`.

**Group E row (no GPU; a Gemini API key).** *Stage-2 numbered units on Gemini (#2366).*
Owed: schema probe (`json` and `schema`), then `shadow` to the minimum sample in `json` mode and again to the same minimum in `schema` mode (each mode needs its own sample; the bars are read per mode), then `compact` on *The Coalfall Commission* and one chapter of an English book, with `analyzer.gemini.structuredOutput` set to `json` and again to `schema`. Record the same figures as the Group B row, plus any `RECITATION` block in either shape and the runner-retry count in `json` mode.
Pass: the same go bars; no new block reason.
Setup: any machine, a Gemini key, the analyzer engine set to Gemini. Criteria: as the Group B row.
Since 2026-12-25 the app does not use the units shape on Gemini (`compact` and `shadow` both run full text), so the steps above cannot be run through the app: this row is settled by the #6180 test, which forces the shape.

## Out of scope

- Languages with no table. Which table languages run on which engine is in "Decision 2026-12-29".
- Stage 1, the chunk budget, the coverage guard thresholds, the structure engine's corrections, `parseChapterStructure`.
- The emotion, instruct, script-review passes.
- A roster-legality filter on `who` (today's `reconcileSentenceCharacterIds` path is unchanged).
- Any change to stored sentences, the analysis cache version, or `openapi.yaml`.
- Changing the default (planned as a later PR; done on 2026-12-24 by owner decision).
- Porting the B-trim calibrated matcher stack.

## Where the design and the code disagreed

1. **"Emotion delivery" kept word for word, and the tag rule rewritten.** The tag rule is the last bullet of "Emotion delivery" (`skills/audiobook-sentence-attribution.md:120-123`). Resolved as plan 298 did: the section is identical except that bullet.
2. **"The streamed sentence counter counts `"id":` entries."** Counting `"id":` on every buffer double-counts a full-text reply and breaks `sentence-progress.test.ts:22-25`; and the tuple shape has no `id`. Resolved in task 7: shape-aware counting of tuples, full-text counts unchanged.
3. **"Optional `Analyzer.runStage2ChapterUnits` (renamed from `runStage2ChapterCompact`)."** `runStage2ChapterCompact` was never built (PR B was not); the units method is new.
4. **The whole-call shift check.** Calibrated offline, it missed every 10-unit run; replaced by EV-RUN, and the shadow's whole-call measure by SH-RUN. The design doc is updated.
5. **"An opening mark joins the unit after it, a closing mark the unit before it."** A straight `"` is both. Replaced by the positional rule; the design doc is updated.
6. **"`StageCall.onUsage` output-token reporting"** assumed every transport reports usage; Ollama does not (finding 11). Task 10 adds it.
7. **The language gate** had four conditions; with the structure engine off, units would be demoted by the narrator default. A fifth condition is added; the design doc is updated.
8. **"Duplicated block cannot occur"** on units: it can, on a body refrain (task 9).
9. **The cross-run control.** The re-analyse route re-runs cast detection (finding 12), so two runs are not the same input. Replaced by the same-run fullB call; the design doc is updated.
10. **The review's citation `emotion-from-tags.ts:48`** for `extractInlineEmotion`: the function starts at `:44`; this plan cites `:44`.

## Self-check: what this plan has not verified

Every `file:line` above was re-read against `main` on 2026-12-11 unless noted.

1. **Coalfall Chapter One holds a 10-unit stretch whose +1 shift changes 2 consecutive informative strong evidence units, and one where it changes at most 1** (task 4's EV-RUN cases), and `"Leave it,"` carries strong `tag-name` evidence for `oduvan` with the committed roster (task 9). Each test asserts its precondition first; if Coalfall lacks it, the implementer uses a synthetic body for that case.
2. **The exact glyph set** the parser leaves uncovered on English beyond quotes (e.g. a stray bracket) was read, not tested. Task 3's tiling and glyph cases are the check.
3. **The full fixture's segmentation** versus units on Coalfall: task 9's word-level agreement assumes the hand-written fixture splits quote from tag as the skill asks.
4. **Structured decoding accepts `stage2UnitsGrammarSchema`, and a local model keeps the order and emits one minified line,** on Ollama, llama.cpp and Gemini `schema` mode. Not sent to a server; the schema probe is the first on-box step. Whether llama.cpp's converter handles a draft-07 tuple was not checked, which is why the loose grammar is sent.
5. **Token figures** (0.20 to 0.24 for minified tuples with the echo; +400 to 500 prompt tokens) come from three tokenizers (Qwen3 BPE, o200k, cl100k) run over the 109 English Gemini calls' replies re-encoded offline, not from a model emitting the shape. A real model may pretty-print or add whitespace; the shadow records measure what it emits.
6. **EV-RUN and SH-RUN were calibrated on units approximated offline** (span offsets plus a regex and a hand abbreviation list), against full-text replies projected onto units, with a clean neighbour-copy shift model, on two English books of one series. A real units reply may disagree with evidence more often than the projected one did; the noise stress stands in for that.
7. **The same-run control assumes fullA and fullB differ only by sampling.** Both are sent the same prompt under different keys within one call; a server-side prompt cache could make fullB a replay of fullA, which would understate the control's disagreement and make bar 2 stricter, never looser. The shadow record's per-call usage shows whether fullB generated its tokens.
8. **Line citations inside the register and wiki** (`next-id` markers, counts) move often; task 13 reads them at commit time.

## Ship notes

Shipped 2026-12-30, when the last change to the format and its language lists merged. Merge commits:

| PR | Merge | Merged | What it delivered |
|---|---|---|---|
| #5114 | `9d255de6e` | 2026-12-04 | this plan, first shape |
| #5218 | `c5c95f88c` | 2026-12-05 | PR A: the B-trim rebuild and the offline replay |
| #5572 | `375a30b50` | 2026-12-11 | parser fixes: `[emphatic]` inside words, quote pairing per paragraph |
| #5631 | `d41e22e33` | 2026-12-11 | plan revised to numbered units |
| #5726 | `c5143876d` | 2026-12-12 | PR B: numbered units, default `full` |
| #6179 | `377828419` | 2026-12-24 | the unit number (tasks 14 to 18), default `compact` |
| #6262 | `2aa98e2b6` | 2026-12-25 | Gemini back to full text |
| #6302 | `4291801dc` | 2026-12-26 | cast order, and the text as prose first (#6294) |
| #6317 | `bda50c293` | 2026-12-26 | the structure engine reads joined lines (#6303) |
| #6354 | `226c34925` | 2026-12-26 | joined lines for hard-wrapped text (#6301) |
| #6387 | `52748719a` | 2026-12-27 | straight single quotation marks (#6321) |
| #6422 | `92af688e3` | 2026-12-27 | misprinted and stray curly marks (#6388, #6389) |
| #6503 | `bdba9620c` | 2026-12-28 | a speech tag that ends in a colon (#6491) |
| #6504 | `e90fbdedf` | 2026-12-28 | joined lines for every book format (#6301), shortened names (#6489) |
| #6536 | `6dcddf888` | 2026-12-28 | the model's speaker is kept when a tag disagrees (#6492) |
| #6539 | `fb46a7f9c` | 2026-12-28 | replies that are right but written differently (#6490) |
| #6540 | `0a3a5b750` | 2026-12-28 | second opinion when all dialogue goes to the narrator (#6494) |
| #6651 | `3f23b6b8b` | 2026-12-28 | a turned apostrophe in the echo check (#6648) |
| #6698 | `7a5582fb7` | 2026-12-29 | finished lines in German dialogue (#6682) |
| #6786 | `153c1c726` | 2026-12-29 | languages per engine from the format test (#6180) |
| #6805 | `47b0a32d7` | 2026-12-30 | Russian dash seams (plan 318, #6593) |
| #6808 | `68092eed5` | 2026-12-30 | strict mode for Gemini's short replies (#6658) |
| #6837 | `d56ccecad` | 2026-12-30 | Russian on the local model (#6593) |

**What differs from the plan** (the dated sections above have the detail):

- The shape is not the B-trim the plan started with, and the reply carries the unit number, which the 2026-12-11 design left out.
- The default became `compact` before any go bar had been passed. The shadow report that the bars need was never produced: on-box rows B112 and E125 were discharged 2026-12-29 and removed from the register, on the app checks and the #6180 blind test ([run sheet](../../testing/2366-stage2-units-onbox-acceptance.md), section 7).
- `UNIT_LANGUAGES` is a list per engine, not one list with English only.
- The units prompt lists the cast in its own order, not most-named first, and gives the text as prose before the numbered lines.
- English chapters with line breaks inside their paragraphs get the short format on joined lines.

**Follow-ups left.** The long (full-text) format is still used here:

- **Gemini, Japanese:** no time saved in the format test (14 of 38 short replies rejected and redone). A later trial in `schema` mode rejected 5 of 36 and saved time, but speaker accuracy in that mode is not measured ("Decision 2026-12-30").
- **Gemini, Chinese:** worse. It lost more text (0.68% against 0.33%) and scored -5.19.
- **Gemini, Russian:** not measured. The test passages are from private books.
- **OpenAI-compatible endpoints, every language but English:** not measured. English is on by owner decision, also without a measurement. [#7159](https://github.com/dudarenok-maker/Castwright/issues/7159) (srv-106) is to measure German, Spanish, French, Japanese, Chinese and Russian there.
- **Dutch, Italian, Portuguese, Finnish and any other language without a quote-rules table:** never measured; the short format cannot run without a table.
- **Chapters with line breaks inside their paragraphs, in any language but English:** the join rule was measured on English only. [#7158](https://github.com/dudarenok-maker/Castwright/issues/7158) (srv-105) is to measure it for German, Spanish, French, Japanese, Chinese and Russian. English chapters that the join rule refuses also run full text.
- Also by design: the knob on `full`, the structure engine off, a forked attribution prompt, and the repeat of a call after a rejected reply.

Also left:

- A short reply that names a person missing from the cast is repeated in full text ([#6546](https://github.com/dudarenok-maker/Castwright/issues/6546); the owner decided on 2026-12-29 to leave it for now).
- Raising the stage-2 chunk budget (see "Follow-ups" above). No ticket.

## Straight single quotation marks (#6321, 2026-12-26)

**The bug.** `'` is also the apostrophe, so the English table leaves the pair `'…'` out (#2279). A book that prints its speech that way had no quotation at all, and every spoken line went to the narrator.

**The rule** (`dialogue-structure/straight-single.ts`). `usesStraightSingleQuotes` decides once per chapter. All must hold:

- outside double quotations it has at least 3 marks that open a quotation and at least 3 that close one behind punctuation;
- the smaller of those two counts is at least twice the number of opening double marks, where a `“`, `‘` or `«` counts as one too (#6389, below). A blank line ends a double quotation that was never closed.

In such a chapter the parser reads the pair as well as the table's pairs:

- A mark opens at a word start. Lower-case dropped letters and decades do not open (`'tis`, `'em`, `'n'`, `'neath`, `'t`, `'90s`).
- A run ends before the next opening mark. Inside that window a mark behind punctuation closes it; without one, the first bare mark does. So `the dogs' boat,'` closes at the comma.
- A lost space (`said.'He`, `guy.''At`) and an added one (`perhaps… ' he`) are read.

The structure engine, the short reply's units, script-review notes, the line joiner, the wrapped-chapter proof and the narrator default with the engine off all use the same test, read off the whole chapter, so every part of a long one agrees. This is the first way in the ticket.

**The fallback tier** (the ticket's second way), for chapters and lines the first way does not read. It only stops the narrator overwrite; it never makes a line speech and never names a speaker.

- A chapter qualifies when outside double quotations it has at least 2 opening and 2 punctuated closing marks, no fewer than its opening double marks (counted as above).
- A line in it is doubtful when it holds such a mark outside a double quotation and outside every quotation that was read.
- A sentence with no speech span on a doubtful line keeps the model's speaker, flagged (`single-unproven:<id>`, confidence below the review threshold). Script review does not note it as narration, and the narrator default with the engine off leaves it.

**Emotion tags.** The importers tag `[shouting]`, `[excited]` and `[hesitant]` on straight-single speech too, using the first way's test (extractor version 10; books pinned to 1-9 keep their text, and from version 11 the test counts curly and angle marks as below). Whichever quotation opens first wins, so a single one inside a double one is not read. The parser reads one line at a time, so a double mark that is not closed on its own line hides no single quotation; a double quotation that runs over a line end and holds a single one gets no tag, and its closing mark is not read as an opening one. In such a chapter a `"` glued to what is before it (anything but white space, an opening bracket, a dash, an ellipsis, `*`, `_` or `'`) opens no quotation either, so speech whose opening mark has lost the space before it (`said,"Go!"`) gets no tag. A dropped letter's mark behind an inserted tag (`'[excited] 'Tis`) does not open.

- This is not limited to English: the importer does not know the language, as for double marks. On 226 real `.txt` books, 5,343 of 5,351 chapters import byte-identically at versions 9 and 10. The other 8 print speech in straight single marks: 6 Chinese, 1 Spanish, 1 English.
- On 9,015 converted chapters (7,504 of them read in single marks), version 10 puts 64,062 tags where the double-quoted original has them (366 at version 9). No tag the original gets and version 9 wrote is lost, and none is doubled. 394 tags do not follow an opening mark (619 at version 9); none of those is new at version 10.

**Evidence is converted text.** Real books' `"…"` were turned into `'…'`, nested `‘…’` into `"…"` and `’` into `'`. `.txt` files went through the product's importer; the others are imported chapter bodies converted afterwards. Replies name every speaker correctly, taken from the units of the original. Chapters of 2,000 characters or more; books split in half by name; the rule was fixed on the develop half.

**Results, held-back half** (spoken pieces given to the narrator). The held-back half has now been used twice: once for the first way alone, and once after the fallback tier. The tier's condition was chosen on the develop half only.

| Source | Spoken pieces | Before | First way only | With the tier | In chapters that are read | Double-quoted original |
|---|---|---|---|---|---|---|
| Gutenberg `.txt` | 27,286 | 91.68% | 1.13% | **0.80%** | 0.46% | 0.39% |
| Standard Ebooks | 145,591 | 98.24% | 2.18% | **0.34%** | 0.05% | 0.00% |
| Library EPUB | 214,805 | 99.11% | 1.17% | **0.55%** | 0.05% | 0.00% |
| Library PDF | 119,083 | 62.41% | 0.49% | **0.34%** | 0.31% | 0.31% |
| All | 506,765 | 89.84% | 1.30% | **0.45%** | 0.13% | 0.09% |

**The limit of 1% is met** for every source (develop half: 0.37%, `.txt` 2.11%). The median book loses 0.06%; 19 of 137 books lose more than 1%, the worst 57%. 96.7% of chapters with 3 or more spoken pieces are read.

**What the tier costs.** A line it keeps also keeps a wrong speaker the model gave to its narration. With every narration piece of the develop half deliberately answered with a character, the pieces left uncorrected rose from 467,631 to 527,799 of 1,652,597 (3.6 points).

**Other real chapters did not change.** Old and new code were compared on every real chapter as printed: joined text, parser spans, engine output, script-review notes, narrator default and units. 11,134 English chapters and about 1,000 in de, es, fr, ru, ja and zh. 128 English chapters changed, all of them ones that print speech or quoted sayings in straight single marks: one library book (EPUB and PDF), the PDFs of two books whose EPUBs use `‘…’`, and three Gutenberg chapters. No chapter in double or curly marks changed, and the tier changed nothing in any chapter that is not read. That is a measurement, not a rule: a chapter with two quoted phrases in single marks and no more double marks than that gets the tier, and keeps a speaker the model wrongly gave to such a line.

In one of those PDFs speech is 36.5% of the letters against 31.3% in its EPUB. In 14 passages sampled from the difference, all were speech: the EPUB often prints the closing mark as `‘`, so its quotations never closed (read since #6388, below). The other PDF cannot be joined, and reads 3.2% against 14.5%.

**Limits**

- Heavily nested storytelling, with fewer single marks outside double ones than double marks, gets neither. The worst held-back book (57%) is one such chapter.
- A chapter with one quotation gets neither.
- A speech that opens with a lower-case dropped letter (`'em`, `'cause`, `'till`) is not read, and neither is a single quotation nested in a single one. The tier keeps its speaker only where a closing mark behind punctuation shows.
- A possessive at a word's end closes a quotation that has no punctuation before its closing mark.
- A dropped letter that is not on the list also breaks a speech from the inside: `'I seen 'im in 'is 'ouse,'` reads as narration plus `'ouse,'`, two pieces in the short reply. The tier keeps the speaker of the narration part.
- A quotation that runs over a hard line end gets no emotion tag.

Books analysed before need a new analysis. Emotion tags need a new import.

### Misprinted closing marks and stray marks (#6388, #6389, 2026-12-27)

**A curly opening mark where only a closing one can stand (#6388).** Automatic curly quotes print `‘` or `“` after a dash, an ellipsis or a space (`standard-‘`, `you. ‘`). The quotation then never closed, and what followed it was read as speech or lost. In English, `repairMisprintedClosers` (`dialogue-structure/parser.ts`) reads such a mark as `’` or `”` when both hold:

1. it stands behind punctuation and before white space or the line end, or behind punctuation and a space with nothing but white space after it on the line;
2. no real closing mark of its pair follows on the line before the same opening mark does. `Fives —“ sweeps the board.”` keeps its opener.

One character is replaced by one, for reading only: stored text and offsets do not change. The parser, `isSpokenLine` and the line joiner use it. The joiner reads all its lines as one, so that a wrap is not taken for the end of a line.

**One stray curly or angle mark (#6389).** It no longer stops the straight-single reading. `“`, `‘` and `«` count as opening double marks do, so the same two ratios decide. What a `“…”` or `«…»` closed on its own line nests is not counted. Tags at import follow from extractor version 11; books pinned to 10 keep their text.

**Measured** on 11,134 real English chapters, old code against new:

- 2,057 lines in 29 books read differently, but only 1,064 different lines: two of the books are copies of one EPUB, the book of the ticket, and 969 of the lines are in it. All but the 32 of one chapter are lines with such a mark. Those 32 are the chapter that the second rule switches on, rightly; none is switched off.
- In the book of the ticket, speech goes from 31.3% to 38.1% of the letters in the EPUB and from 36.5% to 36.6% in the PDF.
- Two PDF chapters are joined differently: each gets a paragraph end at a misprinted mark, and narration that was read as speech is narration again.
- The converted-text measure above, rerun: speech given to the narrator goes from 0.45% to 0.26% on the held-back half and from 0.37% to 0.35% on the develop half. No source gets worse.
- No parser change in the other languages. At import, three of 346 books in other languages gain tags on text in straight single marks: dialogue in the Finnish one, quoted phrases in notes in the two Spanish ones.

**Limits**

- A line whose real opening mark is missing is read as before.
- A misprinted mark that is neither behind punctuation nor set apart at a line end is left alone, as is one set apart in the middle of a line, which may be a nested quotation (`: “ ‘Go,’`).
- The cut of the short reply (`opensText` and `splitCut` in `stage2-units.ts`) still takes `‘` and `“` for opening marks. A closing one has white space after it, so it stays with its own words; only a parser tag written directly behind it would move it.
- A plural possessive further on in the line counts as a real closing mark, so the mark stays an opening one (`‘Wait-‘ She took the boys’ hats.`).
- A spaced opening mark behind punctuation is taken for a closing one when its own closing mark is misprinted too (`He said:“ Go.“ Then he left.`): that speech is then read as narration.
