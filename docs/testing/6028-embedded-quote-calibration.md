# #6028: calibrating a rule for quoted fragments embedded in narration

**Result: no candidate rule meets the bar, so no rule is chosen.** #6030 must not start until the owner decides (see "Closest rule" and "Decision needed").

## What was measured

The dialogue parser's `parseQuoteParagraph` emits every quoted run as a `speech` span. #5982 found that in chapters 7 and 8 of the sitting book (manuscript `mns_oyK7Po6BiT`), 38 of 40 narrator-read "spoken" spans were a quoted fragment (a brand, nickname, title, term, saying) inside a narration sentence, not speech. This step measures candidate rules for telling such a fragment from a real quoted spoken line. No parser file was changed.

Each rule is a pure function of the paragraph text, the run's offsets and the language conventions. Features, all computed from the sentence the run sits in:

- `narrL` / `narrR`: a letter or digit on that side of the run, inside the same sentence.
- `speechVerb`: a `conv.speechVerbStems` stem anywhere in that sentence outside the run.
- `colonBefore`: the run is directly preceded by `:`.
- `endComma`: the run's text ends in a comma, so a tag follows the closing quote.
- `units`: words in the run (for `ja` and `zh`, half the character count).
- `anyPunct`: sentence-final punctuation inside the run.
- `dashLang`: the language has a dialogue dash (`conv.dialogueOpen`): `es`, `fr`, `ru`.

Candidate rules (N is the word limit, swept over 1, 2, 3, 4, 5, 6, 8):

| Rule | Definition |
|---|---|
| R1 | `narrL && narrR && !speechVerb` |
| R2 | R1 and `units <= N` and `!anyPunct` |
| R3 | R2, dash languages only |
| R4 | (`narrL` or `narrR`) and `!speechVerb` and `!colonBefore` and `units <= N` and `!anyPunct` |
| R5 | R4, dash languages only |
| R6 | R5 without the `!colonBefore` test |
| R7 | R4 and `!endComma` |
| R8 | R7, dash languages only |
| R9 | R7 without the `!speechVerb` test |

R1 to R3 are the brief's three. R4 to R9 are mine: R4 and R5 relax "narration on both sides" to "on at least one side", R7 to R9 add the comma test and test whether the verb stems help at all.

## The bar (set before looking at results, not lowered)

On the labelled sample a rule passes only if it reclassifies **0** spans labelled speech, and reclassifies at least **90%** of the spans labelled fragment, including at least 35 of the 38 ch7/ch8 fragments.

## The labelled sample

- **Corpus:** 236 spans drawn with a seeded generator (`mulberry32(6028)`) from the 412 public-domain books, in two strata: "net" (spans some candidate rule would touch) and "rest". Labels: **F** fragment, **S** speech, **X** excluded (a written citation, a Bible verse reference, licence boilerplate, a parse artefact). X is not scored. Counts F / S / X: de 13/13/4, en 10/18/2, es 9/9/4, fr 31/20/14, ja 1/11/0, ru 26/6/33, zh 0/8/4. That is 90 F and 85 S in total, 32 labelled `ru` and 51 labelled `fr`.
- **Sitting book:** 53 quoted runs in chapters 7 and 8, labelled by hand from the span and its sentence: 41 F, 10 S, 2 X (parse artefacts from a stray quote mark). The 41 F are the 38 of #5982's list that this parse reproduces, plus fragments that the narrator did not read. The sitting book appears here as counts only.

Caveats the numbers carry:

1. The corpus sample over-draws the "net" stratum, so fragment recall on it is higher than it would be on a random draw. The corpus-wide counts below are the unweighted truth about how many spans each rule touches.
2. `ru` has only 196 quoted spans in the corpus (its books are dash-dialogue), and 33 of the 65 sampled are X (Bible verse references, English licence text). The Russian evidence for "speech lost" therefore rests mostly on `fr`, `es` and the sitting book.
3. `ja` and `zh` carry few fragments in the sample (1 and 0), so nothing is shown about them either way.

## Results per rule

Dash-only rules (R3, R5, R6, R8) are scored over the dash languages only (`es`, `fr`, `ru`) plus the sitting book. Other rules are scored over every language.

| Rule | N | corpus fragments caught | corpus speech lost | sitting fragments caught | sitting speech lost |
|---|--:|--:|--:|--:|--:|
| R1 | any | 66/90 | 28/85 | 17/41 | 0/10 |
| R2 | 1 | 30/90 | 0/85 | 11/41 | 0/10 |
| R2 | 3 | 51/90 | 4/85 | 16/41 | 0/10 |
| R2 | 5 | 59/90 | 5/85 | 16/41 | 0/10 |
| R2 | 8 | 61/90 | 7/85 | 16/41 | 0/10 |
| R3 | 1 | 20/66 | 0/35 | 11/41 | 0/10 |
| R3 | 3 | 35/66 | 3/35 | 16/41 | 0/10 |
| R3 | 5 | 41/66 | 4/35 | 16/41 | 0/10 |
| R3 | 8 | 42/66 | 5/35 | 16/41 | 0/10 |
| R4 | 1 | 39/90 | 6/85 | 20/41 | 0/10 |
| R4 | 3 | 65/90 | 14/85 | 28/41 | 0/10 |
| R4 | 5 | 78/90 | 16/85 | 29/41 | 0/10 |
| R4 | 8 | 80/90 | 20/85 | 29/41 | 0/10 |
| R5 | 1 | 28/66 | 0/35 | 20/41 | 0/10 |
| R5 | 3 | 46/66 | 4/35 | 28/41 | 0/10 |
| R5 | 5 | 57/66 | 4/35 | 29/41 | 0/10 |
| R5 | 8 | 58/66 | 5/35 | 29/41 | 0/10 |
| R6 | 1 | 28/66 | 0/35 | 20/41 | 0/10 |
| R6 | 3 | 46/66 | 6/35 | 29/41 | 0/10 |
| R6 | 5 | 57/66 | 7/35 | 31/41 | 0/10 |
| R6 | 8 | 58/66 | 8/35 | 31/41 | 1/10 |
| R7 | 1 | 39/90 | 2/85 | 20/41 | 0/10 |
| R7 | 3 | 63/90 | 6/85 | 28/41 | 0/10 |
| R7 | 5 | 75/90 | 6/85 | 29/41 | 0/10 |
| R7 | 8 | 76/90 | 9/85 | 29/41 | 0/10 |
| R8 | 1 | 28/66 | 0/35 | 20/41 | 0/10 |
| R8 | 3 | 45/66 | 4/35 | 28/41 | 0/10 |
| R8 | 5 | 56/66 | 4/35 | 29/41 | 0/10 |
| R8 | 8 | 57/66 | 5/35 | 29/41 | 0/10 |
| R9 | 1 | 42/90 | 2/85 | 24/41 | 0/10 |
| R9 | 3 | 68/90 | 6/85 | 33/41 | 1/10 |
| R9 | 5 | 80/90 | 7/85 | 34/41 | 1/10 |
| R9 | 8 | 81/90 | 10/85 | 34/41 | 1/10 |

(N = 2, 4 and 6 are in the harness output, `6028-scores.json`; they lie between the rows shown.)

**Nothing passes.** The rules that lose no speech anywhere (R2/R3/R5/R6/R8 at N=1) catch 28 to 42 of 66 to 90 corpus fragments (31% to 47%) and 11 to 20 of the 41 sitting fragments. Every rule that catches 90% of corpus fragments loses 4 or more real turns. The best sitting result, R9 at N=5, catches 34 of 41 (the bar is 35 of 38) and still loses one real turn.

### Corpus-wide spans each rule would reclassify

All quoted spans the parser emits from non-dash paragraphs, and how many each rule would turn into narration (N = 5 unless noted):

| Rule@N | de | en | es | fr | ja | ru | zh |
|---|--:|--:|--:|--:|--:|--:|--:|
| all quoted spans | 36635 | 88397 | 5706 | 8371 | 13587 | 196 | 161773 |
| R1 | 7517 | 2954 | 1313 | 2066 | 4027 | 56 | 68690 |
| R2@5 | 5211 | 1692 | 861 | 1101 | 1483 | 50 | 5854 |
| R3@5 | n/a | n/a | 861 | 1101 | n/a | 50 | n/a |
| R4@5 | 6718 | 3352 | 1164 | 1341 | 1946 | 64 | 7765 |
| R5@1 | n/a | n/a | 511 | 550 | n/a | 40 | n/a |
| R5@5 | n/a | n/a | 1164 | 1341 | n/a | 64 | n/a |
| R7@5 | 5994 | 1485 | 1031 | 1200 | 1935 | 64 | 7737 |
| R8@5 | n/a | n/a | 1031 | 1200 | n/a | 64 | n/a |
| R9@5 | 7506 | 2099 | 1491 | 1655 | 2653 | 67 | 8882 |

## Why the rules fall short

Detail for R5 at N=5 (the closest rule), from the harness `detail` mode:

- **Speech it loses (4):** `fr` "Il est ému", pensa Milady (no speech-verb stem fires in the tag); `es` a bare `Ya está` after `diciendo:--` (the colon is followed by a dash, which the `colonBefore` test does not see); `es` "las palabras «Soy un asesino»" (a quoted utterance introduced by a noun, no verb); `ru` a short quoted sentence followed by a dash tag, whose verb sits past the run.
- **Sitting fragments it misses (12 of 41):** 7 are blocked by `speechVerb` firing on a word elsewhere in the sentence (2 of them also follow a colon); 2 more follow a colon alone (a quoted saying after "said:"); 2 are a whole-sentence quotation with no narration beside it (a proverb, a bottle brand after a dash); 1 has internal sentence-final punctuation.
- The English and German stem lists miss common tag verbs ("exclaimed", "faltered", "entgegnete"), so `speechVerb` is a weak guard outside Russian. R9 shows the verb test is worth little: dropping it raises sitting recall from 29 to 34 of 41 at the cost of one more speech span lost.
- A short quoted word cannot be told from a short quoted reply by shape alone. Of the 85 corpus speech spans, 27 are 1 to 3 words ("Nein,", "Ya está", "Ring the bell,"). Every rule that catches most one-word fragments also reaches these when the tag has no stem.

## Closest rule

**R5 at N=5** (dash languages `es`, `fr`, `ru`; narration on at least one side; no speech-verb stem in the sentence; no colon before; at most 5 words; no sentence-final punctuation inside the run):

- corpus fragments caught: 57 of 66 (86%), under the 90% bar;
- corpus speech lost: **4 of 35** (the bar is 0): the four spans listed above;
- sitting fragments caught: 29 of 41, under the bar of 35 of 38; sitting speech lost: 0 of 10;
- corpus-wide it would reclassify 1,164 `es`, 1,341 `fr` and 64 `ru` spans.

The zero-loss variant is **R5 at N=1**: 28 of 66 corpus fragments (42%), 20 of 41 sitting fragments, 0 speech lost, 511 `es`, 550 `fr`, 40 `ru` spans. It is safe on this sample and misses more than half the sitting fragments.

## Decision needed from the owner

The brief's rule is: no rule passes, so none is chosen. Options, for the owner:

1. Accept a zero-loss but narrow rule (R5 at N=1, or R8 at N=1) and treat the rest of the fragments as the metric's job, not the parser's.
2. Accept R5 or R8 at N=3 to 5 knowing it will turn some short real replies into narration (4 of 35 on this sample), and have the parser keep the span but mark it low-confidence instead of deleting it.
3. First improve the inputs the rules lean on: tag-verb stems for `fr`, `es`, `en` and `de`, a `:--` aware colon test, and a Russian stem list that does not fire on unrelated words. Then re-run this harness. The harness and labels are in place, so this is cheap.

Out of scope here, as the brief says: the dash-reopen case (narration reopened as speech by a dash, the 40th entry of #5982) is a different mechanism, and the metric in `server/src/store/attribution-health.ts`.

## Examples (public-domain text, from the labelled corpus sample)

Fragments R5 at N=5 reclassifies correctly:

- `fr` "…le titre de «fils de David» était suffisamment justifié…" (a title)
- `fr` "…la compagnie «des soeurs», il était vaniteux…" (a term)
- `es` "…los «estudiantes» se ponían enfrente con el capote…" (a word)
- `es` "…el vacilante «macareno» resistíase con voz que olía a vino…" (a word)

Speech R5 correctly leaves alone:

- `fr` «Bah! un de plus!» dit Pencroff… (final punctuation inside the run)
- `fr` «Ô mon Dieu! faites que je ne le revoie jamais!» (no narration beside it)
- `es` «¡Madre mía! No me causa indignación que estés irritada…» (too long, punctuation)

Speech R5 wrongly reclassifies (the four above), for instance:

- `fr` «Il est ému», pensa Milady
- `es` …diciendo:--«Ya está»

## How to re-run

The harness is `C:\Claude\castwright-corpus\6028-embedded-quote-sweep.mts`, outside the repo, beside the earlier harnesses. It imports the parser from the worktree through `2288-corpus-lib.mts` (set `CW_REPO`). From the worktree as working directory:

```
npx tsx C:\Claude\castwright-corpus\6028-embedded-quote-sweep.mts sweep   # counts + sample
npx tsx C:\Claude\castwright-corpus\6028-embedded-quote-sweep.mts score   # scores every rule
npx tsx C:\Claude\castwright-corpus\6028-embedded-quote-sweep.mts detail R5 5
```

Inputs: the corpus under `C:\Claude\castwright-corpus\books\<lang>\*.txt`; the labels `6028-labels.json` (corpus, keyed by index into `6028-sample.json`) and `6028-sitting-labels.json`; and `6028-sitting-ch78.json`, a private scratch extract of the sitting book's chapters 7 and 8, located by manuscript id `mns_oyK7Po6BiT` with a read-only search of the workspace's `state.json` files. That scratch file is never committed. Two runs of `sweep` produce the same sample (identical file hash).
