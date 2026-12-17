# #5982: narrator-read spoken spans in chapters 7 and 8, sorted by cause

## Method

The narrator-read spoken spans were listed with `scripts/measure-attribution.mjs` (`LIST_NARRATOR_SPOKEN=1`) on a scratch copy of the kept 2026-12-14 analysis of manuscript `mns_oyK7Po6BiT`, with the analysis cache rebuilt from the copy's `manuscript-edits.json`. No model was run. The run reproduces `onbox-2026-12-14/2254/nw-after.json` on the gated counts: 100 narrator-read of 2122 spoken for the book, 23 of 163 in chapter 7 and 17 of 170 in chapter 8. Each of the 40 listed spans for those two chapters got one primary cause, judged from the span, its paragraph and the neighbouring sentences.

## Counts

| Cause | ch7 | ch8 | Total |
|---|---:|---:|---:|
| A. Narrator's own speech | 0 | 0 | 0 |
| B. Missed speaker tag | 1 | 0 | 1 |
| C. Lost track in an untagged exchange | 0 | 0 | 0 |
| D. Scene or POV change | 0 | 0 | 0 |
| E. Not really dialogue | 22 | 17 | 39 |
| F. Source-text problem | 0 | 0 | 0 |
| G. Other | 0 | 0 | 0 |
| **All** | 23 | 17 | 40 |

## Entries

| # | ch | Sentence ids | Cause | Correct speaker | Reason |
|---:|---:|---|---|---|---|
| 1 | 7 | 15 | E | `narrator` | Quoted TV brand name inside a narration sentence. |
| 2 | 7 | 60 | E | `narrator` | Borderline: a quoted outburst the narration says the character would have made, but never utters. A dramatised reading could give it to `maxim`. |
| 3 | 7 | 132 | E | `narrator` | One quoted slogan word, cited by the first-person narrator as what a group likes to say. |
| 4 | 7 | 166 | E | `narrator` | Quoted proverb inside the narrator's reflection. |
| 5 | 7 | 171 | E | `narrator` | Quoted nickname for a building type. |
| 6 | 7 | 236 | E | `narrator` | Quoted name of a toy weapon. |
| 7 | 7 | 246 | E | `narrator` | Quoted weapon name inside a reported (indirect) request. |
| 8 | 7 | 268 | B | the mother (no cast id) | A real utterance in quotes; the sentence before it says the character's mother said it. She has no cast id (closest: `unknown-female`). Borderline with E, as it is remembered speech. |
| 9 | 7 | 615 | E | `narrator` | Quoted turn of phrase (scare quotes). |
| 10 | 7 | 666 | E | `narrator` | Quoted nickname for a hand gesture. |
| 11 | 7 | 854 | E | `narrator` | Quoted name of a train route. |
| 12 | 7 | 859 | E | `narrator` | Quoted letter used as a sign. |
| 13 | 7 | 1004 | E | `narrator` | Quoted car make. |
| 14 | 7 | 1022 | E | `narrator` | Quoted cigarette brand. |
| 15 | 7 | 1025 | E | `narrator` | Quoted cigarette brand (first of two in this sentence). |
| 16 | 7 | 1025 | E | `narrator` | Quoted cigarette brand (second of two in this sentence). |
| 17 | 7 | 1101 | E | `narrator` | Borderline: a quoted stock saying that a group of analysts is said to repeat. No individual speaker. |
| 18 | 7 | 1109 | E | `narrator` | Quoted book title used as a maxim inside reported speech. |
| 19 | 7 | 1187 | E | `narrator` | Quoted slang word. |
| 20 | 7 | 1253 | E | `narrator` | Quoted car model. |
| 21 | 7 | 1279 | E | `narrator` | Quoted piece of jargon. |
| 22 | 7 | 1280 | E | `narrator` | Quoted spell name. |
| 23 | 7 | 1768 | E | `narrator` | Quoted drink brand. |
| 24 | 8 | 19 | E | `narrator` | Quoted band name. |
| 25 | 8 | 19 | E | `narrator` | Quoted song title. |
| 26 | 8 | 191 | E | `narrator` | Quoted band nickname. |
| 27 | 8 | 207 | E | `narrator` | Quoted idiom the narrator is discussing. |
| 28 | 8 | 217-222 | E | `narrator` | Narration after a speech tag. A dash inside the narration is read as reopening the speech, so the whole tail of the paragraph counts as one spoken span. The spoken words themselves are correctly given to `anton-gorodetsky`. |
| 29 | 8 | 361 | E | `narrator` | Quoted brand on a shopping bag. |
| 30 | 8 | 556 | E | `narrator` | Quoted mineral water brand. |
| 31 | 8 | 668 | E | `narrator` | Quoted restaurant name. |
| 32 | 8 | 1321 | E | `narrator` | Quoted motorcycle make. |
| 33 | 8 | 1322 | E | `narrator` | Quoted motorcycle make. |
| 34 | 8 | 1327 | E | `narrator` | Quoted term. |
| 35 | 8 | 1340 | E | `narrator` | Quoted motorcycle make. |
| 36 | 8 | 1362 | E | `narrator` | Quoted car model (first of two in this sentence). |
| 37 | 8 | 1362 | E | `narrator` | Quoted car model (second of two in this sentence). |
| 38 | 8 | 1371 | E | `narrator` | Quoted term. |
| 39 | 8 | 1394 | E | `narrator` | Quoted spell name. |
| 40 | 8 | 1403 | E | `narrator` | Quoted newspaper title. |

## Limits

- Only the spans the measurement lists were sorted. Speech whose opening dash is missing from the source is not listed, so it is not counted here.
- Chapters other than 7 and 8 were not sorted, so this does not show whether their narrator-read spans have the same mix.

## Suggested next step

**E (not really dialogue) dominates: 39 of 40.** In 38 of them the "spoken line" is a quoted name, title, brand, term or saying inside narration; the other (ids 217-222) is narration reopened as speech by a dash. The narrator is the right reader for these.

The one change to investigate first: **stop counting a quoted fragment embedded in a narration sentence as a spoken span.**
