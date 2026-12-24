# 308 — Test the short stage-2 format across styles, languages and engines

> Status: draft
> Issue: [#6180](https://github.com/dudarenok-maker/Castwright/issues/6180). Builds on plan [298](298-stage2-compact-output.md) (#2366).
> URL: none (measurement tooling, then a default change).

## Goal

Decide, for each engine and language, whether the short stage-2 reply format (`compact`) should be the default, from a real-model comparison with the full-text format (`full`). Then set the defaults to what was measured.

PR #6179 turns `compact` on for English on every engine, by owner decision, ahead of this measurement. So for English this plan can switch it **off**; for the other languages it can switch it **on**.

## What is compared

Every sampled chapter chunk goes through production's own stage-2 path (`attributeChapterStage2`), with the structure engine on, four times:

| Arm | Format |
|---|---|
| F1, F2 | `full`, twice |
| C1, C2 | `compact`, twice |

The two passes show how much a format disagrees with itself; a difference between formats only counts beyond that. Arm order rotates per chunk, so a slow or warm model does not favour one arm. A rejected short reply falls back to full text inside the arm, as in production: that is the result a user gets, and its extra time counts.

Roster, prompt, model, context size and reasoning (`off`, or the model's lowest) are identical in all four arms. Escalation is **off** in every arm: it would hide what stage 2 did, and it cost 134 s for 0 accepted lines in the last run. The app leg (section "App leg") runs with production settings, escalation included.

## Engines

- **Local:** `qwen38-cw-iq3-80k` on Ollama, on the RTX 5070 Ti only.
- **Gemini:** the shipped default model, `analyzer.gemini.structuredOutput` at its default (`json`).

They are measured and decided separately and never pooled. If a model's name or context size changes during the run, that engine's sample restarts.

## Sample

All book text stays in `C:\Claude\castwright-corpus\6180\`. The repo gets only a manifest: source, book id, chapter, chunk offsets, SHA-256 of the text, language and style tags. The manifest is committed **before** the first measured run and not changed after it.

### English: 90 chunks, with human labels

Main source: the [Project Dialogism Novel Corpus](https://github.com/Priya22/project-dialogism-novel-corpus) (PDNC): 28 novels, every quotation marked with its speaker by people, plus a character list with aliases. The README states CC-BY 4.0. Pin commit `e507a27b89a85c1e9710a897ad0b3f5a9ad73dc4`. In `data/<Novel>/` the files are `novel_text.txt`, `quotation_info.csv` and `character_info.csv` (the README names two of them differently). The README calls the spans byte offsets; check that against `quoteText` before trusting it.

Also used: the committed Coalfall chapter and the four hand-corrected *Playing with Fire* chapters (modern prose, and the only text here a model is unlikely to have memorised). The silver chapters are not used: their labels came from a model.

Each chunk carries one tag from each row, and each tag needs at least 12 chunks:

| Style | Tags |
|---|---|
| Narration | first person, third person |
| Dialogue marks | double quotes, single quotes |
| Dialogue share | heavy (over 50% of words), light (under 20%), middle |
| Speakers in the chunk | up to 2, 3 to 4, 5 or more |
| Period | classic, modern (after 1920) |

If a tag cannot reach 12, the manifest says so and the report gives no verdict on it. Chunks from one novel: at most 6.

### Other languages: 30 chunks each, no labels

German, Spanish, French, Russian, Chinese and Japanese: every language with a table in `dialogue-structure/lang/`. Source: the public-domain Gutenberg texts already in `C:\Claude\castwright-corpus\books\<lang>\`. At least 5 books and at most 6 chunks per book. Russian has 9 texts there; if fewer than 5 are fiction with dialogue, add public-domain ones from Gutenberg or Russian Wikisource and record the source and licence. Each language covers its real dialogue styles: dash and guillemets for es, fr and ru; low-high quotes and guillemets for de; corner brackets for ja; curly quotes and corner brackets for zh. Poetry, plays, dictionaries and non-fiction are left out.

Dutch, Italian, Portuguese and Finnish have no table, so the short format cannot run there. The report lists them as "not eligible, stays full".

**Rosters.** English: built from `character_info.csv` (ids by the server's own id rule, aliases kept). Other languages: production's stage 1, run once per book on the local model and frozen, then used by both engines and all arms.

## Scoring

Everything is measured per **speech word**: a word inside dialogue. Narration is reported, not gated.

### English: against the labels

Accuracy = speech words given the labelled speaker, over all labelled speech words. A word missing from the result counts as wrong. Score = mean(C1, C2) − mean(F1, F2), with a 95% interval from a bootstrap that resamples **novels**, then chunks inside them (10,000 draws, fixed seed).

### Other languages: blind reading of the disagreements

Where C1 and F1 name different speakers, the script writes a card: the passage with context, and the two answers in random order, unlabelled. A reader answers *A*, *B*, *neither* or *unclear*. Two readers (separate Claude sessions, no knowledge of the formats) read every card; a card they disagree on goes to a third. Up to 60 cards per language and engine, drawn at random; when there are more, results scale up and the interval says so.

Score = (words where compact was right − words where full was right) / all speech words, with the same bootstrap, resampling books.

**The readers are tested first.** They read 100 English cards from PDNC where the label is known. Below 90% agreement with the labels (leaving out *unclear*, which may be at most 15%), the reading cannot decide anything, and every other language stays as it is. This is a limit worth stating: the readers are models, tested only in English.

### Reported for every engine and language

Fallback rate by reason; wall time and output tokens per arm, fallbacks included; text loss (words in the chunk absent from the result); lost speakers (someone both F arms give at least 3 units and both C arms give fewer than half); F1 vs F2 and C1 vs C2 disagreement; every figure per style tag and per book.

## Decision rule

Fixed here, applied by `decide()` in the script. For each engine and language, `compact` is **on** only if every line holds:

| Check | Bar |
|---|---|
| Accuracy | score at least −0.5 points, and the interval's low end at least −1.5 points |
| Text | no word lost by compact that full keeps |
| Lost speakers | none where the label or the readers side with full |
| Time | compact's total time, fallbacks included, at most 70% of full's |
| No bad style (English) | no tag with 12 or more chunks scores below −2.0 points with its whole interval below 0 |

Outcomes:

- **on**: every bar holds.
- **off**: any bar fails.
- **undecided**: fewer than 80% of the planned chunks finished, or the accuracy score passes but its interval's low end is under −1.5. The default stays where it is, and the report says what sample would settle it.

If only the style line fails, the outcome is still **off**: there is no per-style switch, and adding one is not part of this plan.

Changing a bar after the first measured run needs the owner, and the report must say it happened.

## How the default is stored

Today `UNIT_LANGUAGES` is one list for every engine. It becomes a table per engine, `UNIT_LANGUAGES: Record<'local' | 'gemini', readonly string[]>`, starting as `['en']` for both, so behaviour does not change until the outcome is applied. OpenAI-compatible endpoints count as `local`. The knob keeps its three values: `compact` means "short where the table allows it", `full` turns it off everywhere. If no engine keeps any language, the knob's default goes back to `full`.

## App leg

The harness starts from a given roster, so it cannot see the import, stage 1, the job, the stored files or the screen. One leg goes through the real server and browser: *The Coalfall Commission* in en, ru, zh and ja (the committed files) plus one public-domain chapter in de, es and fr, on a workspace of its own, once with `full` and once with `compact`, on the local model. Languages not yet in the table use the measurement override and are marked as such. Check for each:

1. the analysis finishes, and every source sentence is in the stored result once, in order, with no `[tag]` left in it;
2. the "Attributed ~N" counter moves and ends at the total;
3. cast list and chapter count are the same in both;
4. on Gemini, en and one other language only.

## Tasks

Every task commits to `feat/server-6180-format-matrix`. Code lives in `server/src/analyzer/attribution-eval/format-matrix/`, its command in `server/scripts/stage2-format-matrix.ts`. None of it is reachable from the app except task 1.

1. **Per-engine table and measurement override.** Table as above; `resolveStage2Shape` takes the engine. `outputShapeOverride` also accepts `'units'`, which skips the knob and the language list but keeps the structure-engine and forked-prompt conditions. No caller in the app passes it. *Tests:* a language in one engine's list only; the override in a language outside the list; the app's two job paths pass their engine. *Mutations:* read the other engine's list; let `'units'` skip the forked-prompt check.
2. **Sentence splitting for zh and ja.** `splitUnitSentences` splits after `。！？…` and any closing quote or bracket that follows, and no longer throws. The echo for a line with no spaces is its first two characters (first one, if that is all there is); the units prompt says so only for zh and ja, so the prompt for other languages is byte-identical. *Tests:* the committed zh and ja Coalfall files and the classical fixtures tile completely, with no empty unit; nested brackets; `……`; an en prompt snapshot unchanged. *Mutations:* drop the closing-bracket rule; use the first character only.
3. **Corpus import.** A script fetches PDNC at the pinned commit into the corpus folder and turns a novel into labelled chapters and a roster, in the harness's existing schemas. It refuses a quotation whose span does not match its text and reports the count. *Tests:* on a small invented novel with accents, a nested quotation and a quotation interrupted by a tag. *Mutation:* treat byte offsets as character offsets.
4. **Runner.** `run --engine <e> --shard <name> --max-minutes <m>` runs the four arms, appends one JSON line per finished arm (figures and per-word speaker ids, no text), and skips finished arms when restarted. It records build SHA, model, context size and prompt hashes on every line and refuses to add to a file whose header differs. It stops cleanly at the time limit. An arm that throws is recorded as failed and tried once more on the next start. *Tests:* with a mock analyzer: resume, rotation, time limit, header mismatch, one failed arm. *Mutations:* do not skip finished arms; ignore a header mismatch.
5. **Scorer, cards and `decide()`.** As specified above. `cards` writes the unlabelled cards and a separate key file; `score` reads the answers; `report` writes the Markdown. *Tests:* hand-built results for each outcome and each bar on its own; the bootstrap is reproducible; the cards never contain the arm name. *Mutations:* each bar removed in turn; resample chunks instead of novels.
6. **Sample and rosters.** Pick the chunks, run stage 1 for the other languages, write and commit the manifest and shard list: `en-1`, `en-2`, `en-3`, then one per language. No measured arm runs here.
7. **Pilot.** One chunk per language on both engines, four arms, into a `pilot` file that is never scored. Includes two controls: a result with two characters' lines swapped must make accuracy fall by the expected amount, and `full` scored against itself must give 0. Reports time per shard; any shard over 150 minutes is split here, before measuring.
8. **Local, English:** three runs, one shard each.
9. **Local, other languages:** six runs, one shard each.
10. **Gemini:** two runs, English, then the rest.
11. **Reader test,** 100 PDNC cards.
12. **Blind reading,** two tasks: de, es, fr; then ru, zh, ja.
13. **App leg.**
14. **Report and outcome.** Run `decide()`, commit the report (`docs/testing/6180-stage2-format-matrix.md`), and set the table and knob default to the outcome, with tests that pin it. Update plan 298, `INDEX.md`, both release notes, and rows B112 and E125 on all three surfaces: settle what this run proves, keep what it does not (such as llama-swap).
15. **Verify and open the PR.**

## Running it

- Local runs use their own Ollama on `127.0.0.1:11435`, pinned to the 5070 Ti, started by the task and stopped by its process id at the end. Before starting, check `nvidia-smi`: if something else is using that card, wait up to 30 minutes, then stop and report. Never stop another process.
- Estimate from the last run (about 120 s for a full-text call, 25 s for a short one): 2.4 hours per 30-chunk shard, so about 22 hours of GPU for the nine local shards. The pilot replaces this estimate.
- Gemini uses the server's own rate limiter. A daily limit stops the shard cleanly; the next start continues it.
- Runs are never measured while a local agent lane or a book render is using the card.
- Nothing here reads or writes the owner's workspace or `~/.castwright`: set `USER_SETTINGS_FILE` and `WORKSPACE_DIR` to scratch paths.

## Out of scope

Dialogue tables for more languages; a per-style or per-book switch; other models; tuning the prompt on the results (that would need a fresh sample); script review and rendering.

## Known limits

- PDNC's novels are famous. A model may know who says a line. That lifts both formats, and may hide a difference; the *Playing with Fire* and Coalfall chapters are reported on their own for this reason.
- Its labels cover quotations only, so narrator lines wrongly given to a character are seen in the reported narration figure, not in the gate.
- 30 chunks per language can show a clear loss, not a small one. That is why a wide interval gives **undecided**, not **on**.
- A result holds for the models measured, not for a different one.

## Ship notes

(Filled in when the status becomes `stable`.)
