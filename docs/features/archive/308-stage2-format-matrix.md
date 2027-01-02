---
status: stable
shipped: 2026-12-30
owner: null
---

# 308 — Test the short stage-2 format across styles, languages and engines

> Status: stable, shipped 2026-12-30 (see "Ship notes"). 2026-12-29: the defaults are set (see "How the default is stored"). Results: [6180-stage2-format-matrix.md](../../testing/6180-stage2-format-matrix.md). The app leg passed on the local model and on Gemini (see "App leg"). 2026-12-30: Russian was compared on the local model and switched on there (see "Russian on the local model").
> Issue: [#6180](https://github.com/dudarenok-maker/Castwright/issues/6180). Builds on plan [298](298-stage2-compact-output.md) (#2366).
> URL: none (measurement tooling, then a default change).
> Revised 2026-12-24 after an adversarial review that ran the real code on the sources: see "What the review changed".

## Goal

Decide, for each engine and language, whether the short stage-2 reply format (`compact`) should be the default, by comparing it with the full-text format (`full`) on a real model. Then set the defaults to what was measured.

PR #6179 turns `compact` on for English on every engine, by owner decision, ahead of this measurement. So this plan can switch English **off**, and other languages **on**.

2026-12-29: main has since moved on. It took Gemini off altogether (plan 298, "Decision 2026-12-25"), so on Gemini **undecided** meant off, and "for English, undecided means the short format stays on" held for the local model only.

"End to end" here means import to stored attribution, in two parts: a scored comparison of stage 2 on many books, and an app leg through the real server and browser. Script review and audio rendering read the stored result, which has the same shape in both formats, and are not tested.

## What is compared

One **passage** is about 5,000 characters of one chapter (about 2,500 for zh and ja), cut at paragraph ends, after line unwrapping. A quarter of the passages are long, about 12,000 characters in every language. That is over production's 9,000-character section budget, so its later-section prompt, with preceding context, is also tested; 10 of the 15 calls in the last on-box run were of that kind.

Each passage goes through production's own `attributeChapterStage2`, structure engine on, once per format. The order alternates between passages. A rejected short reply falls back to full text inside its arm, as in production.

Ten English passages are also run a second time in both formats, on the local model only. That shows how much a format disagrees with itself. It is reported, not scored: at temperature 0.2 a second pass is close to a repeat.

Roster, model, context size and reasoning (`off`, or the model's lowest) are the same in both arms. Escalation is off: it would hide what stage 2 did. The app leg runs with production settings.

## Engines

- **Local:** `qwen38-cw-iq3-80k` on Ollama, on the RTX 5070 Ti only.
- **Gemini:** the shipped default model, structured output `json` (the default when this was measured). The results were measured with `json` for both formats; since #6658 the default is `auto`, which sends the short arm of a `gemini-` model as `schema` (plan 298). The script ignores the environment variable and loads no saved settings, so it now runs `auto` only; to repeat them, run a checkout from before #6658.

Decided separately, never pooled. If a model or its context size changes, that engine's sample restarts. OpenAI-compatible endpoints are not measured; see "How the default is stored".

## Sample

All book text, rosters, raw replies and results stay in `C:\Claude\castwright-corpus\6180\`. The repo gets a manifest: source, book id, chapter, offsets, SHA-256, language, tags. It is committed before the first scored run and does not change after it.

**Every source is unwrapped first.** PDNC and most Gutenberg files break lines at about 60 characters, and the dialogue parser treats each line as a paragraph: on *Pride and Prejudice* that hides nearly all speech (4% of characters instead of 55%). Lines inside a paragraph are joined with a space, or with nothing for zh and ja, keeping an offset map.

**Books come from a named list only**, checked by reading their catalogue entry, never picked by a script that favours dialogue. The list excludes erotic texts and anything sexual about minors. Gutenberg ids 31284, 52200, 52205, 25286 and 24156 are in the local corpus and must never be used, opened for sampling, or sent to a model.

### English: 120 passages, with human labels (Gemini runs 60 first)

Main source: the [Project Dialogism Novel Corpus](https://github.com/Priya22/project-dialogism-novel-corpus) (PDNC), CC-BY 4.0 per its README, pinned at `e507a27b89a85c1e9710a897ad0b3f5a9ad73dc4`. Each novel has `novel_text.txt`, `quotation_info.csv` (speaker and span of every quotation) and `character_info.csv` (names and aliases).

- Ten of its 28 novels have lost their apostrophes and are left out: DaisyMiller, HowardsEnd, NightAndDay, NorthangerAbbey, SenseAndSensibility, TheGambler, TheInvisibleMan, ThePictureOfDorianGray, TheSignOfTheFour, WhereAngelsFearToTread. That leaves 18, at most 7 passages each.
- About 5% of quotations name a speaker by an alias; resolve through `Aliases`.
- Spans and text are compared on letters and digits only.
- All files use straight double quotes, unlike real ebooks. So a third of the passages keep them, a third get curly double quotes (`“ ”`) and a third British single quotes (`‘ ’`, with `’` for apostrophes). The script converts every quote mark in the passage, not only the labelled ones: a few belong to letters and signs. Never write a straight `'` as a quote: the parser reads it as an apostrophe and finds no dialogue at all.
- Added to these: the committed Coalfall chapter and the four hand-corrected *Playing with Fire* chapters. The latter are git-ignored and exist only in the primary checkout, `server/src/analyzer/attribution-eval/corpus/`; copy them to the corpus folder first.

Tags, reported for each passage: first or third person; quote style; dialogue share (over 50% of words, under 20%, between); speakers (up to 2, 3 to 4, 5 or more); book type (literary, crime, children's, other); year. Every tag is shown with its number of novels; under 4 is marked "few books".

### Contemporary English: 20 passages, no labels

PDNC ends in 1934. Four or more novels published after 2000 under a licence that allows this use (for example Creative Commons releases by their authors) cover present-day genre fiction. Scored by blind reading, reported beside English, and not part of its rule.

### The owner's library: present-day English (added 2026-12-28, before any result)

The contemporary group is 4 books by 2 authors, so its score may be about those authors. A second group, `library`, takes present-day English from the owner's own e-books: 60 passages from 27 books by 27 authors, at most 3 a book, about a quarter long. English originals first published from about 1980; no non-fiction, collections or translations. The books were chosen by hand (lesser-known where an author has a choice; the world-famous ones are tagged) and the passages by the fixed seed. The library is mostly genre series fiction, so literary and crime fiction are barely covered.

- Text comes through the app's own EPUB import and is not unwrapped. No passage trips `hasWrappedLines`; a book whose every passage did was swapped for another by the same author. The contemporary group's exclusions apply. Chapters that are not the story, and those that start in the last 15% of a book, are left out.
- The books are private and commercial and the repository is public. `library.json` beside the manifest holds opaque ids, tags, hashes and counts only. The books, the table of ids, the passages and the rosters stay under the corpus folder.
- Tags: person, quote style, dialogue share, genre, decade, famous. `speakers` counts the names beside speech verbs, an estimate, since no roster exists when the passages are chosen.
- Rosters as for the other languages. Scored by blind reading, up to 80 cards. **Local engine only**: the runner refuses these books for Gemini. The cards hold book text, so who reads them is the owner's choice.
- **The rule.** Present-day English is what users mostly read. If the short format's score on `library` is -2.0 or higher, it stays on for local English. If it is below -2.0, the result goes to the owner with the reason for the losses. Nothing here changes `UNIT_LANGUAGES`.
- **Power.** 60 passages cannot tell -2 from 0. With the spread between passages seen so far (13 to 32 points), the 95% interval will be about 3 to 8 points either side. The rule reads the score, not the interval: the report prints both.

### Other languages: 60 passages each, 30 of them first, no labels

German, Spanish, French, Chinese and Japanese, from the Gutenberg texts in `C:\Claude\castwright-corpus\books\<lang>\`: at least 10 fiction books per language, at most 6 passages each, covering each language's real dialogue marks. The Chinese texts there are Ming, Qing and early vernacular, and the Japanese about 1910 to 1940. The report says so: a pass covers those, not modern books.

**Not in this plan:**

- **Russian.** When this plan was written, the parser missed 60% of Russian speech/tag seams, which alone would mis-voice about 1% of words (plan 298). Plan [318](318-russian-dash-seams.md) (#6593) has since fixed the parser. None of the 9 Russian texts here is usable fiction, so Russian needed its own run with this tooling, on other books. It was made on 2026-12-30: see "Russian on the local model".
- **Dutch, Italian, Portuguese, Finnish.** They have no dialogue table, so the short format cannot run. They stay on `full`.

**Rosters.** English: from `character_info.csv`. Others: production's stage 1 on the local model, on the sampled chapters only, frozen and used by both engines and formats. A book has one roster, made from all its sampled chapters at once, not from the first half only.

## Scoring

Counted in **speech words**: words inside dialogue. For zh and ja, characters, because their text has no spaces and a "word" there would be a whole clause.

The model's `full` reply retypes the text; about 0.4% (local) and 2.4% (Gemini) of characters could not be found again by exact match in the saved runs. So a reply is located by letters and digits only, and accuracy is reported twice: with unlocated words counted wrong (the score) and leaving them out.

**English:** accuracy = speech words given the labelled speaker ÷ labelled speech words. Score = compact − full, in points.

**No labels:** where the formats name different speakers, a script writes a card: the passage in context and the two answers in random order, with no hint of the format. Two readers (separate Claude sessions) answer *A*, *B*, *neither* or *unclear*; a third settles a split. Up to 80 cards per language and engine for each half that is run, drawn at random; the score scales up when there are more. Score = (words where compact was right − words where full was right) ÷ all speech words.

**Interval:** 95%, bootstrap over books, then passages; 10,000 draws, fixed seed.

**A failed arm.** An arm that errors is tried once more on the next start. Only passages where both formats finished are scored. Failures are counted per format and by reason, and have their own row in the rule. Gemini's copied-text filter blocks a whole book at a time and is likelier to hit `full`; counting that as wrong answers would hide any real loss in `compact`.

**The readers are tested before the other languages use any GPU time.** They read 100 cards: real disagreements from the English run, plus cards made from the committed labelled German Coalfall chapter. They must agree with the labels on at least 90%, with at most 15% *unclear*. If they fail, the chain stops and asks the owner, because no other language can be decided. If the owner says to go on with English alone, the English Gemini run, outcome, app leg and pull request still follow. Before this test the other languages use the GPU only for the short pilot. Reading errors pull a score towards 0, so the measured error rate is printed beside every reader-based result.

**Also reported:** fallback rate by reason, wall time, output tokens, text loss, lost speakers in each direction, every figure by tag and book.

## Halfway check (owner decision 2026-12-25)

Test less where the evidence is already clear: run half of each sample, check, and run the other half only where the answer is still open. When this was decided no accuracy figure of any scored run had been looked at.

- Each engine and language runs its **first half** (30 of 60; for Gemini English 60 of 120), is scored, and gets the rule. **on** or **off** settles it. **undecided** runs the rest, and the rule is then applied to the whole sample. Local English is not halved: it had already run in full. The 20 contemporary passages all belong to the first half and still decide nothing.
- **Owner's decision 2026-12-26:** two-way halving stays, so a language may be settled **on** or **off** at halfway. The check uses the normal rule with the normal bars, row 7 at −1.5 included. There is no condition on how often a worse format may end on: the owner accepted that, when the short format is really 2 points worse, a language other than English ends **on** in up to 14.4% of simulated runs, against 5.0% for the rule on the whole sample with no halving. When this was decided no accuracy figure of any scored run had been looked at.

  The simulation of both checks (`simulate`: 1,000 runs each, 2,000 bootstrap draws, seed 308, 120 passages and 18 books for English, 60 and 10 for another language), in percent **on / off / undecided**:

  | sample | compact worse by | swap rate | whole sample only | two checks (settled by the first) |
  |---|---|---|---|---|
  | English | 0 | 0 | 100 / 0 / 0 | 100 / 0 / 0 (100) |
  | English | 0 | 1 in 60 | 64.3 / 0.5 / 35.2 | 74.5 / 0.4 / 25.1 (59.3) |
  | English | 0 | 1 in 30 | 40.6 / 1.1 / 58.3 | 52 / 1.4 / 46.6 (38.1) |
  | English | 0 | 1 in 15 | 19.7 / 0.9 / 79.4 | 25.7 / 1.4 / 72.9 (17.8) |
  | English | 1 | 0 | 17.4 / 26.7 / 55.9 | 33.1 / 24.8 / 42.1 (31) |
  | English | 1 | 1 in 60 | 9.2 / 17.7 / 73.1 | 18.4 / 19.5 / 62.1 (22.1) |
  | English | 1 | 1 in 30 | 8.4 / 12.3 / 79.3 | 13.2 / 15 / 71.8 (14.6) |
  | English | 1 | 1 in 15 | 4.2 / 7 / 88.8 | 6.6 / 10.9 / 82.5 (10.1) |
  | English | 2 | 0 | 1.6 / 84.6 / 13.8 | 5.2 / 82.7 / 12.1 (36.9) |
  | English | 2 | 1 in 60 | 1.1 / 47.8 / 51.1 | 3.1 / 52.8 / 44.1 (28.5) |
  | English | 2 | 1 in 30 | 0.4 / 33.4 / 66.2 | 1.8 / 39.2 / 59 (22.1) |
  | English | 2 | 1 in 15 | 0.4 / 19.6 / 80 | 1.1 / 25.6 / 73.3 (14.9) |
  | Other language | 0 | 0 | 100 / 0 / 0 | 100 / 0 / 0 (100) |
  | Other language | 0 | 1 in 60 | 57.6 / 0.1 / 42.3 | 72.9 / 0.1 / 27 (61.9) |
  | Other language | 0 | 1 in 30 | 35.1 / 0.3 / 64.6 | 50.6 / 0.3 / 49.1 (39.8) |
  | Other language | 0 | 1 in 15 | 16.5 / 1.2 / 82.3 | 27.1 / 1.6 / 71.3 (20.4) |
  | Other language | 1 | 0 | 26.4 / 3.3 / 70.3 | 42.8 / 3.3 / 53.9 (35.5) |
  | Other language | 1 | 1 in 60 | 13 / 5.6 / 81.4 | 26.3 / 5.6 / 68.1 (22.3) |
  | Other language | 1 | 1 in 30 | 8.7 / 5.2 / 86.1 | 19.5 / 6 / 74.5 (16.7) |
  | Other language | 1 | 1 in 15 | 3.8 / 5.4 / 90.8 | 10.4 / 6.8 / 82.8 (10.8) |
  | Other language | 2 | 0 | 5 / 28.5 / 66.5 | 14.4 / 28.2 / 57.4 (15.9) |
  | Other language | 2 | 1 in 60 | 2.3 / 24.1 / 73.6 | 9 / 25 / 66 (13.7) |
  | Other language | 2 | 1 in 30 | 1.5 / 19.2 / 79.3 | 6.7 / 21.3 / 72 (11.8) |
  | Other language | 2 | 1 in 15 | 0.3 / 13.2 / 86.5 | 4 / 16.6 / 79.4 (11.2) |

- Rows 3, 5 and 6 need no reading. If one of them already says **off** at halfway, no cards are made for that language.
- The second pass over ten English passages is dropped for Gemini. It was reported, never scored.
- The outcomes of the halfway check belong to the build they were measured on and are not looked at again: `halfway.json` beside the manifest holds build `348808911e5ce52b`'s, `halfway.<build>.json` a later build's. `run --half rest`, the halfway check and the report refuse another build's outcomes.
- An engine and language with no result at all in the build (a private-book language on Gemini) is left out of the file and named as not measured. One with some results and unfinished arms is refused, as is a check with nothing measured. `run --half rest` and `cards --half rest` refuse a pair that was left out; where a `run` still has another language's rest, it runs that and names the pair.

## Decision rule

Applied by `decide()`, for each engine and language, in this order. **Rows 3, 4 and 8 were changed on 2026-12-27/28 by the owner, after results were seen.** The first rule is under "The first rule" below.

| # | Outcome | When |
|---|---|---|
| 1 | **undecided** | fewer than 80% of the planned passages finished |
| 2 | **off** | the score is −0.5 or lower **and** its whole interval is below 0 (a clear loss) |
| 3 | **off** | compact saves no time: its time is that of full or more |
| 5 | **off** | compact's share of lost words is over full's by more than 0.1 points |
| 6 | **off** | `compact` failed outright on more passages than `full`, by over 2 points of the sample |
| 7 | **on** | the interval's low end is −1.5 or higher |
| 8 | **on**, **off** or **undecided** | anything else. Where nothing more is run (local English, and a language whose second half is in): **on** if the score is −2.0 or higher, else **off** until the reason is known. At halfway: **undecided**, and the rest is run |

- **Rejected replies** (the old rows 3 and 4: more than 20% of short calls falling back, or compact's output tokens over 70% of full's) no longer switch a language off. They count through row 3: they cost time.
- **Time** is the wall time of the arms of the scored passages, without rate-limit waits, with every second request, fallback and failed try. A reused call counts with the time it took when it was made ("Reusing saved replies").

**The first rule**, in force until 2026-12-27: rows 1, 2, 5, 6 and 7 as above; row 3 switched off for fallbacks in more than 20% of short calls, row 4 for output tokens over 70% of full's, and row 8 was always **undecided**.

**Undecided** leaves the default as it is, and the report says what sample would settle it.

Lost speakers and weak styles do not decide anything on their own: a good format would trip a "none allowed" rule by chance more often than not. A tag scoring below −2 points, or 3 or more speakers lost net of those `full` loses, is put at the top of the report for the owner.

**Checking the rule.** The noise that matters is a whole character swapped for another in a passage, which is too rare for the pilot to measure. So `decide()` is run on simulated data at fixed swap rates (0, 1 in 60, 1 in 30, 1 in 15) for equal formats and for one that is 1 or 2 points worse, and the report prints how often each gets the wrong answer. The review's simulation, on assumed noise at 1 in 30:

| | on | off | undecided |
|---|---|---|---|
| English, equal formats | 68% | 1% | 30% |
| English, compact 2 points worse | 0% | 84% | 16% |
| Other language, equal formats | 49% | 1% | 49% |
| Other language, compact 2 points worse | 1% | 54% | 45% |

So under the first rule a wrong **off** or a wrong **on** is rare, and **undecided** is common. For English, undecided means the short format stays on.

The bars were to be fixed from the first scored run on. The owner changed rows 3, 4 and 8 after it (2026-12-27/28), so the outcomes of the new rule are a decision taken with the results in view, not the test as it was set up.

**The new rule on simulated data** (`simulate`, both checks, run 2026-12-28; accuracy noise only). Nothing ends **undecided**. A format really 2 points worse ends **on** in about half the runs for another language (47 to 53%) and in 15 to 51% for English; an equal format ends **off** in up to 11% (another language) and 4% (English).

## Revision 2026-12-26: the short format was fixed (#6294)

- **Old short format, local English, 120 passages:** `full` 89.81% of speech words right, `compact` 86.20%, a score of −3.61. **undecided** by the rule.
- **The fix** (plan 298, "Revision 2026-12-26"): the units prompt lists the cast in its own order and gives the text as the book prints it before the numbered lines. All later runs use the fixed format.
- **20 of the 120 English passages were used to choose the fix.**
- **The decision bars are unchanged.**
- **Saved results carried over:** the saved `full` results and the trial's `compact` results are used only because every prompt's SHA-256 is identical to the one this build writes (the first prompt of each passage, rebuilt: 120 of 120 for each format).

## Revision 2026-12-28: main merged in, and results of two builds

Main's parser and engine changes (#6491, #6492, #6494, #6301/#6489, #6490) now apply to both formats. Results made before the merge came from another build.

- The runner already refuses to add to results of another build. The scorer, the cards and the report now refuse mixed builds as well. A card key states its build; a key without one is read as build `348808911e5ce52b`, the only build of the results made before 2026-12-28. The report states the server code of each engine's results.
- `halfway.json` states no build: it is read as build `348808911e5ce52b`'s. A later build makes its own check.
- A Chinese or Japanese line ending in `。！？」』）】》］` is a finished line for `hasWrappedLines`.

## Reusing saved replies (2026-12-28)

A later server build gets its own results without repeating calls that have not changed.

- **What matches.** A call is answered from a saved reply only if the engine, the model, the context size, the output cap, the transport's source, the system prompt, every message, the schema, the temperature, the reasoning setting and the extra parameters are all the same, and it is the same passage, format, pass, try and occurrence. Anything else is a missing call. For Gemini the output cap in the key is the configured knob, because the resolved number depends on the model list.
- **Two uses.** `run` makes only the missing calls. `reuse` makes none: it writes the results that need none and lists the missing calls per engine, language and passage. A missing call can lead to more (a short reply that falls back adds a full one).
- **Where.** Each build has `<corpus>/builds/<build>/` with its results, saved calls (`<engine>/calls.jsonl`) and cards. The results of build `348808911e5ce52b` stay where they were and are never written to. `status` counts per build.
- **Time.** A reused call keeps the time the original call took, so a format's time is the time its calls took when they were made. No reused call counts as zero.
- **The first build's results saved no requests.** `index --src <old server/src>` runs that build's own code over its saved replies, records each request it sends, and keeps only the arms whose sentences it reproduces: local 628 of 628 (854 requests), Gemini 580 of 580 (987). The time of each call was not saved, so an arm's time is shared among its calls by output tokens. A reply's finish reason was not saved either: a reply that is not JSON and was its call's only reply is read as cut off at the output limit. The pilot is not indexed: it comes from another build and is not scored.
- **After the next change on main** nothing needs doing: run `reuse` to see the missing calls, then `run`.

## Cards of a later build

A later build's card sets are drawn after the earlier ones, so that cards already read are not read again.

- **The same card** means the same passage, the same marked line, the same text around it and the same speaker from each format. Only then, and only where the earlier readers had settled it, are its answers carried over.
- **The draw stays random.** The new disagreements are split into those the earlier set could have drawn and those it could not (and, at a later build still, by the groups of the set before). Each group gets its share of 80 cards by size, at least one. The cards the earlier set drew are kept, being a random draw of their group, and the rest of the share is drawn at random from the group's undrawn ones. Each card then counts for its group's size over its group's cards. A set can hold more than 80 cards, when the kept ones exceed a group's share.
- A set made before the population was recorded is drawn again from its own results. Where that does not give the same set, every card is read afresh.
- The reader test measures the readers, not the code, and is not repeated.

## How the default is stored

`UNIT_LANGUAGES` is a table: `Record<'local' | 'gemini' | 'openai', readonly string[]>`. Since 2026-12-29: `local` has `en`, `de`, `es`, `fr`, `ja`, `zh`, and since 2026-12-30 `ru` (#6593, below); `gemini` has `en`, `de`, `es`, `fr` (Japanese and Chinese stay on the full format: `ja` saved no time, with 14 of 38 replies rejected and redone; `zh` lost more text, 0.68% against 0.33%, and scored -5.19); `openai` (any OpenAI-compatible endpoint) keeps `['en']` as set by the owner's decision and is marked "not measured". The engine is the one in use when a chapter starts, so a chapter after a fallback follows the new engine's list.

Gemini results of the test (score of the short format against the full one): Spanish +1.38 (short took 42% of the time of the full one), French -0.26 (40%), German +1.99, English -0.58 over all 119 passages (+0.77 on the first 60, where the test stopped).

The knob keeps its three values. `compact` means "short where the table allows it". If no engine keeps any language, the knob's default returns to `full`.

## Russian on the local model (2026-12-30, #6593)

**Setup.** Local Ollama 0.40.26, model `qwen38-cw-iq3-80k`, context 32768, reasoning off, structured output `schema`, RTX 5070 Ti. 60 passages (57,415 words) from 14 present-day Russian books by 13 authors that were not used to tune the parser (plan [318](318-russian-dash-seams.md)), 20 passages in each of the three dialogue-share bands. The books are private, so nothing was run on Gemini.

**First half** (30 passages, on `main` before this change): score -0.80 (95% interval -2.41 to +0.02), undecided. 11 of 46 short replies were rejected: 9 `echo-mismatch` (the model copied the opening dash as the line's first word; in the 6 that could be checked, every line that gave a real word was in step) and 2 `unknown-speaker` (a Cyrillic roster id written in Latin letters). A passage took 149 s on average in full and 63 s short.

**Both causes were fixed** (plan [298](298-stage2-compact-output.md), "Revision 2026-12-30"), and all 60 passages were then run.

| Figure | Full | Short |
|---|---|---|
| Wall time, total | 8487 s | 1759 s (20.7%) |
| Wall time, average per passage | 141 s | 29 s |
| Output tokens | 457,139 | 80,764 (17.7%) |
| Text loss | 0.28% | 0.08% |
| Lost speakers | 13 | 13 |

- **Score: +1.46** (95% interval -1.20 to +4.78), outcome `on` by row 7 of the rule.
- **Rejected short replies:** 0 of 75.
- **Readers:** 94 cards, of 150 disagreements, read blind by two readers, with a third for 3 splits (plus 1 carried). Short right 29, full right 23, neither 31, unclear 11.
- **By dialogue share:** over 50% +1.20, between +0.54, under 20% +5.33.
- **By book:** 4 of the 14 books scored below -1 (lowest -5.56, on 4 passages); 4 scored above +5.

**Limits.**

- The fixes were found on the first half's replies, so only the second half was unseen by them.
- The readers are models, tested in English and German only.
- The `halfway` command could not be used at the time, because it also wanted Gemini results; it now leaves out a pair that was not measured. The undecided first half was read from `report`, and the rest was run.
- These are passages, not whole books. One whole-book check was run afterwards (on-box row B115, since removed from the register; see "App leg").

## App leg

After the table is set, on a scratch workspace and the local model: *The Coalfall Commission* in English, plus one public-domain book of about 15,000 characters in each language that was switched on, each once with `full` and once with the default. One English run on Gemini. Check:

1. the analysis finishes, with the same chapter count in both runs;
2. in the short run every source sentence is stored once, in order, with no `[tag]` in it (`full` can drop text on a healthy run, so this is not asked of it);
3. the "Attributed ~N" counter on screen moves and ends at the total.

The fallback rate is reported only: a short book makes about six calls, too few to judge it.

A failure of 1 to 3 on a language takes that language out of the table, corrects the report and tests of task 16, and is filed as a bug.

**Result, 2026-12-29.** One short book per language with default settings. The matching `full` runs were not made, so "same chapter count in both runs" was not checked.

| Engine | Language | Short calls | Rejected short replies | Source text stored once, in order |
|---|---|--:|--:|---|
| local | en | 4 | 0 | yes |
| local | de | 2 | 1 (`echo-mismatch`) | yes |
| local | es | 3 | 0 | yes |
| local | fr | 4 | 0 | yes |
| local | ja | 3 | 0 | yes |
| local | zh | 3 | 0 | yes |
| gemini | en | 4 | 0 | yes |
| gemini | de | 2 | 1 | no: the full-format rerun dropped a `~` and misspelled a word |
| gemini | es | 3 | 0 | yes |
| gemini | fr | 4 | 0 | yes |

The local runs used build `57997501d`; the last splitter fixes came after it. Gemini Spanish and French ran again on the final splitter (`de6a866ea`). The progress counter was read from the server's event stream, not from the screen. It ended at the total, except in an English chapter of two sentences, where the last figure sent was 1 of 2. In German it went back once on each engine, when the rejected chunk was sent again in the full format. It was not recorded for Chinese, because the test script stopped on an extra heading after the analysis had finished; the Chinese text was compared afterwards.

**Result for `ru`, 2026-12-30.** Run after Russian was switched on, on the local model, on 3 chapters (87,557 characters) of a present-day Russian novel, not a public-domain passage, and with the default format only ([observations](../../testing/onbox-2026-12-30/6593-russian-book.md)). Check 1: the analysis finished; with no `full` run, the chapter counts were not compared. Check 2: 14 short calls, 2 rejected and redone in full (1 `unknown-speaker`, 1 `shifted`); every source sentence is stored once and in order, with no `[tag]`; the stored text is identical to the book except one word in chapter 5, in a section redone in full. Check 3: the counter reached its total (620 of 620) in the event stream; the screen was not watched.

## Tasks

All on branch `feat/server-6180-format-matrix`. Code in `server/src/analyzer/attribution-eval/format-matrix/`, command in `server/scripts/stage2-format-matrix.ts`. Only tasks 1 to 3 touch code the app runs.

1. **Table and measurement override.** The table; `resolveStage2Shape` takes the engine; both job paths pass it. `outputShapeOverride` also accepts `'units'`: skips the knob and language list, keeps the structure-engine and forked-prompt conditions; no app caller passes it. An optional callback reports the fallback reason. *Mutations:* read another engine's list; let `'units'` skip the forked-prompt check.
2. **zh and ja: sentences and echo.** `splitUnitSentences` splits after `。！？…` plus any closing quote or bracket. The echo is the first two characters, cut the same way on both sides of the comparison. The units prompt says so for zh and ja only; other languages' prompts stay byte-identical. *Tests* use the committed zh and ja files. *Mutations:* drop the closing-bracket rule; cut only one side. Also fix one German case in the same function's input: `„Geh jetzt“sagte er` (no space) must keep the closing mark with the speech.
3. **zh and ja: names and splits.** `orderRosterByMentions` finds names inside unspaced text (it now sees 4 of 52 mentions in zh Coalfall); `locateSplit` works on characters there. *Mutations:* go back to whole tokens in each. Since 2026-12-26 (#6294) the names half is gone: the cast is listed in its own order and `orderRosterByMentions` is removed.
4. **Import.** Unwrapping with an offset map; PDNC fetch; labels with start and end offsets (a new schema, since the harness's own has none); aliases; the three quote styles. *Tests* on a small invented novel. *Mutations:* skip the unwrap; ignore aliases; convert only the labelled quote marks. Two tickets: text (unwrap, quote styles), then PDNC (fetch, labels, aliases).
5. **Runner.** `run --engine <e> --group <g> --max-minutes <m>` works through the manifest and stops cleanly at the limit; a restart continues. Saves every raw reply in the corpus folder, so a scoring bug never needs the GPU again. Each line carries build, model, context size and prompt hashes; a mismatch is refused. If the GPU disappears it stops at once and says so, without recording that passage as failed. *Mutations:* redo finished arms; ignore a mismatch; count a lost GPU as a failed arm.
6. **Scorer and `decide()`.** *Tests:* each row of the rule alone and their order; a reproducible bootstrap; the simulation. *Mutations:* each row removed; resample passages instead of books.
7. **Cards and report.** *Tests:* a card never names a format; the key is a separate file; the scaling. *Mutation:* always put compact first.
8. **Sample.** Choose the books, tag, cut, commit the manifest. No passage may trip `hasWrappedLines` (`stage2-output-shape.ts`): the app would give it `full` in both arms. Two tickets: English and contemporary English, then the other languages. Over all labelled English passages together, the parser's speech share must be within 5 points of the labels' share.
9. **Rosters** for the passages without labels: three tickets, after the reader test, for all sampled chapters.
10. **Pilot.** Two passages per language on both engines, never scored, with rosters made for those chapters only. Swapping two characters' lines must lower accuracy by the expected amount; `full` against itself must score 0. Prints the time estimate and the rule's simulated error rates.
11. **Local English:** three tickets.
12. **Reader test.**
13. **Local, other languages and contemporary English:** eight tickets, of the first half.
14. **Gemini:** three tickets, of the first half, spread between the local ones about four apart, so that each falls on its own quota day.
15. **Blind reading:** three tickets (de and es; fr and contemporary English; zh and ja).
16. **Halfway check and outcome.** The simulation of both checks, cards for each half and the `halfway` command; the rest is run and read only for what is undecided. Then run `decide()`, commit the report (`docs/testing/6180-stage2-format-matrix.md`), set the table and knob default with tests that pin them. Update plan 298, `INDEX.md`, both release notes, and rows B112 (discharged 2026-12-29, removed from the register) and E125 (discharged 2026-12-29, removed from the register) on all three surfaces: settle what this proves, keep what it does not (such as llama-swap).
17. **App leg.**
18. **Verify and open the PR.**

## Running it

- **A measuring ticket is "take the next 60 minutes of work"** (the lane kills a run after 90), not a fixed shard. It runs the next unfinished passages of its group, posts progress and hands on. If its group is already finished it says so and passes on, so spare tickets cost nothing. If the last ticket of a group ends with work left, it files one more like itself before handing on. A ticket that did no work never files another: it reports why, with the quota reset time if that is the reason, and blocks.
- **Halves.** `run` and `rosters` take `--half first|rest`; without it they take everything. The halves come from the manifest alone: in each of en, de, es, fr, zh and ja, books in a seeded order, one passage from each in turn, until half is reached, with the share of long passages within 10 points of the group's. Each passage keeps the order of formats it has in the whole manifest. `rest` takes only the languages `halfway.json` lists as undecided for that engine (`rosters`: for either), and stops if the file is missing.
- **Time.** From the saved records, a full call takes about 144 s and a short one 22 s. The local passages make about 27 hours if every half runs, and about 18 if every language settles at halfway, plus fallbacks, plus the rosters (5 to 7 hours, for all passages at once). The pilot replaces this figure.
- **Gemini** allows 500 requests a day on the default model. The first halves need about 600 to 700, so two quota days. The rest of every language left undecided adds at most about as many again. A daily limit ends the ticket cleanly.
- **Graphics card.** Local runs start their own Ollama on `127.0.0.1:11435`, pinned to the 5070 Ti, and stop it by process id. If the card is in use, wait up to 30 minutes, then report. If `nvidia-smi` says the GPU is lost, block the ticket at once: only a reboot brings it back. It dropped out twice on 2026-12-24.
- Nothing reads or writes the owner's workspace or `~/.castwright`: set `USER_SETTINGS_FILE` and `WORKSPACE_DIR` to scratch paths.

## What the review changed

It ran the real parser and splitter on the sources and simulated the rule. The first draft: kept the sources' line breaks; had an accuracy rule that switched off an equal format in a fifth to a third of simulated runs, plus "none allowed" rules for lost words and speakers; assumed a splitter was all zh and ja needed; tested the readers after spending the GPU time; saved no raw replies; planned tickets too long for one run and too many Gemini calls for one day; and had an app leg that could not run in that order.

## Known limits

- PDNC's novels are famous, and a model may know who says a line. That lifts both formats and may hide a difference. *Playing with Fire*, Coalfall and the contemporary group are shown on their own for this reason.
- PDNC labels quotations only. Narration wrongly given to a character is reported, not gated.
- The readers are models, tested in English and German only.
- The result holds for the models measured.
- Chapters with line breaks inside their paragraphs (most PDFs, hard-wrapped text files) use `full` outside English, whatever this test decides; English ones are joined first where that is safe (#6301). The sample is unwrapped first, so it says nothing about them.

## Out of scope

Dialogue tables for more languages; a per-style or per-book switch; other models; tuning the prompt on these results, which would need a fresh sample.

## Ship notes

Shipped 2026-12-30, with the Russian comparison. Merge commits:

- #6786, `153c1c726`, 2026-12-29: the test tooling, the report and the defaults (#6180).
- #6837, `d56ccecad`, 2026-12-30: Russian on the local model (#6593).

Automated tests: `server/src/analyzer/attribution-eval/format-matrix/*.test.ts` (among them `decide.test.ts`, `runner.test.ts`, `score.test.ts`, `cards.test.ts`) and `server/src/analyzer/stage2-units.test.ts`.

**What differs from the plan** (the sections above have the detail): rows 3, 4 and 8 of the decision rule were changed after results had been seen; the sample was run in halves; Russian, first left out, was compared afterwards; and in the app leg the matching `full` runs were not made and the progress counter was not watched on screen.

**Follow-ups left.** The long format is still used for Gemini in Japanese (no time saved), Chinese (worse) and Russian (not measured, private passages), for OpenAI-compatible endpoints in every language but English (not measured), for languages that were never measured (Dutch, Italian, Portuguese, Finnish and others without a quote-rules table), and for chapters with line breaks inside their paragraphs outside English. Two tickets cover part of this: [#7158](https://github.com/dudarenok-maker/Castwright/issues/7158) (srv-105), joining those lines in the six other languages, and [#7159](https://github.com/dudarenok-maker/Castwright/issues/7159) (srv-106), the short format on OpenAI-compatible servers in the six other languages. Figures and reasons: [plan 298, "Ship notes"](298-stage2-compact-output.md#ship-notes).

Also left: a reading card still shows the raw id when a format names a speaker who is not in the cast list (`format-matrix/cards.ts`, `namesOf`), which can hint at the format (noted on #6180, #7158 and #7159; to be settled before the tool is used for another test).
