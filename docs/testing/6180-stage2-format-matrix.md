# Stage-2 reply format: test results (#6180)

Design and decision rule: [plan 308](../features/archive/308-stage2-format-matrix.md). The short format itself: [plan 298](../features/archive/298-stage2-compact-output.md). Finished 2026-12-29.

Stage 2 decides who speaks each sentence. In the **full** format the model writes every sentence out again. In the **short** format (`compact`) it answers with a sentence number, the first word and the speaker. This test ran both on the same passages and set the default from the outcome.

## What was decided

| Engine | Short format on | Full format kept |
|---|---|---|
| Local model | English, German, Spanish, French, Japanese, Chinese | Russian and every other language |
| Gemini | English, German, Spanish, French | Japanese, Chinese, Russian and every other language |
| OpenAI-compatible endpoint | English (not measured, by owner decision) | everything else |

The short format goes on where it saves time and is not clearly worse. A language still uncertain after its second half goes on at -2.0 points or better.

**The owner changed this rule on 2026-12-27 and 28, after seeing results.** The first rule left uncertain languages alone and switched off for many rejected replies. So these outcomes are a decision taken with results in view, not the test as it was first set up. On simulated data the new rule lets a format that is really 2 points worse go on in about half the runs. Plan 308, "Decision rule", has both versions.

Most of the table rests on that change. Seven of the ten measured languages that are on are there only through the new 2-point row: German, Spanish, French and Japanese on the local model, and German, Spanish and French on Gemini. English on Gemini is an eighth, counting all its passages (below). Under the first rule they would be undecided and keep the full format. An earlier build's halfway check (`halfway.json`) had also answered "off" for German and Chinese on the local model and for every language but English on Gemini. Fixes to the short format and the new rule turned five of those seven to "on".

## How it was measured

- **Passages.** English novels with human speaker labels, public-domain books in the other five languages, four contemporary English novels, and 60 passages from a private library (local model only; ids and counts, no titles). Each passage ran once per format.
- **Scoring.** English against the labels. The other languages by blind reading: two readers, who never saw which format an answer came from, judged a random sample of the disagreements, and a third settled their splits. The readers are models; against known answers they were wrong 9% of the time (12.9% on real disagreements; the rest were planted errors, all found), which pulls every score towards 0.
- **Models.** Local: `qwen38-cw-iq3-80k` on an RTX 5070 Ti, context 32768. Gemini: `gemini-3.5-flash-lite`, JSON mode.

## Read this before using a figure

- **The averages hide weak spots.** French on Gemini is level overall (-0.26), but books that mark speech with « » score about 16 points worse in the short format, over 9 novels; books that use dashes make up for it. The four contemporary English novels score below zero on both engines, with intervals too wide to act on. "For the owner" lists every such group.
- **English on Gemini is really about level, not +0.77.** The table shows the first 60 passages, because the halfway check stopped there. An earlier build had already run the other half, and those saved replies fit this build too. All 119 passages give -0.58 (-4.97 to +1.99); the second half alone gives about -2, nearly all from one novel. On all the passages it is on through the 2-point row. Books with five or more speakers (-3.50) and with British quotation marks (-2.64) score lowest, over 19 novels each.
- **Japanese on Gemini is off because it saves no time**, not for accuracy, which was not read: 14 of 38 short replies were rejected and redone in full, so the short format took 114% of the full format's time.
- **Chinese on Gemini is off because it loses text**: 0.68% against 0.33%, nearly all in one book (`zh-24032`, 5.8%). Its score, -5.19, would have switched it off too, under the 2-point row. It took about 65% of the time. On 18 of its cards a made-up id stood where a name should be, mostly on the full side, which can hint at the format; without them the score is -3.07. One of the 60 passages is missing: Gemini kept answering that it was overloaded.
- **Some Gemini Chinese passages ran four at a time**, so their wall times are not comparable with the rest. Tokens and scores are.
- **52 failed Gemini tries were removed by hand** from the saved results before the runs were finished (HTTP 503, the service was overloaded), so that those passages could run again. The report below therefore says "tries: none" and its times leave them out. 33 of the 48 in the backup were full-format tries and 15 short, so counting them would favour the short format slightly.
- **Only the speaker was scored, not where sentences are cut.** Review of the change found that the short format cut Spanish and French sentences after titles such as `Dr.` or `MM.`, which is heard as a pause inside a name: 4 to 10 cuts per language and engine in these results, against 0 or 1 in the full format. That was fixed after the test (#6180, `stage2-units.ts`), so the results here were made without the fix.
- **The results belong to build `8c1188e0221784fc`.** `main` has changed the speaker rules and the echo check since. Both formats go through the same rules. To print this report again, use commit `3f74ea565`: later code draws the reading cards differently and refuses these ones.

## Not tested

Dutch, Italian, Portuguese, Finnish (Russian was tested later, below); modern Chinese and Japanese books; OpenAI-compatible endpoints; Gemini in `schema` mode, except a Japanese trial on 2026-12-29 (29 passages; 5 of 36 short replies rejected against 14 of 37 without it, 53% of the full format's time against 115%; accuracy not measured); other models; text with line breaks inside its paragraphs.

## Russian, added 2026-12-30 (#6593)

Russian was compared on its own, on the local model only, after this test: score +1.46 (95% interval -1.20 to +4.78) over 60 passages from 14 present-day books by 13 authors, short format on. It is not in the report below, and the table under "What was decided" gives the outcome of 2026-12-29: `ru` has since joined the local row. Setup, figures and limits: [plan 308, "Russian on the local model"](../features/archive/308-stage2-format-matrix.md#russian-on-the-local-model-2026-12-30-6593).

---

The rest of this file is the output of `stage2-format-matrix.ts report`, unedited. One sentence at its end is out of date: since #6301 an English chapter with line breaks inside its paragraphs uses the short format when its lines can be joined.

## Report: stage-2 reply format test (#6180)

## Outcome

Score is compact minus full, in points of speech words.

Server code of the results: local 8c1188e0221784fc, gemini 8c1188e0221784fc.

| engine | language | passages | score | 95% interval | readers' error rate | outcome | row |
|---|---|---|---|---|---|---|---|
| local | en | 120 of 120 | +2.27 | +0.66 to +4.19 | — | on | 7 |
| local | contemporary | 20 of 20 | -8.03 | -28.23 to +1.28 | 9.0% | beside English | — |
| local | library | 60 of 60 | +0.11 | -1.39 to +1.56 | 9.0% | stays on | — |
| local | de | 60 of 60 | +0.43 | -4.35 to +3.78 | 9.0% | on | 8 |
| local | es | 60 of 60 | +0.62 | -2.10 to +4.04 | 9.0% | on | 8 |
| local | fr | 60 of 60 | +3.09 | -1.96 to +9.23 | 9.0% | on | 8 |
| local | ja | 60 of 60 | +1.42 | -4.77 to +8.65 | 9.0% | on | 8 |
| local | zh | 30 of 30 | +1.17 | -0.97 to +4.51 | 9.0% | on, settled at halfway | — |
| gemini | en | 60 of 60 | +0.77 | -1.19 to +2.93 | — | on, settled at halfway | — |
| gemini | contemporary | 20 of 20 | -2.76 | -15.03 to +7.24 | 9.0% | beside English | — |
| gemini | de | 60 of 60 | +1.99 | -1.62 to +6.44 | 9.0% | on | 8 |
| gemini | es | 60 of 60 | +1.38 | -5.67 to +10.37 | 9.0% | on | 8 |
| gemini | fr | 60 of 60 | -0.26 | -7.89 to +8.94 | 9.0% | on | 8 |
| gemini | ja | 30 of 30 | — | — | 9.0% | off, settled at halfway | — |
| gemini | zh | 59 of 60 | -5.19 | -17.21 to +4.49 | 9.0% | off | 5 |

Reader test: passed. English: 61 of 70 agree (87.14%), unclear 0.00%, error rate 12.86%; German: 30 of 30 agree (100.00%), unclear 0.00%, error rate 0.00%; all: 91 of 100 agree (91.00%), unclear 0.00%, error rate 9.00%.

## For the owner

- local contemporary: bookType: other scores -8.03 over 4 novels
- local contemporary: dialogueShare: between scores -14.90 over 4 novels
- local contemporary: dialogueShare: over 50% scores -6.97 over 3 novels (few books)
- local contemporary: person: third scores -13.02 over 3 novels (few books)
- local contemporary: quoteStyle: straight scores -8.03 over 4 novels
- local contemporary: year: 2003 scores -2.55 over 1 novels (few books)
- local contemporary: year: 2004 scores -25.64 over 1 novels (few books)
- local de: dialogueMark: „“ scores -3.29 over 4 novels
- local de: year: 1815 scores -9.35 over 1 novels (few books)
- local es: dialogueMark: «» scores -3.44 over 4 novels
- local es: dialogueShare: under 20% scores -2.73 over 9 novels
- local es: year: 1605 scores -2.11 over 1 novels (few books)
- local es: year: 1898 scores -3.92 over 1 novels (few books)
- local fr: year: 1844 scores -3.64 over 2 novels (few books)
- local fr: year: 1869 scores -2.27 over 1 novels (few books)
- local fr: year: 1894 scores -11.79 over 1 novels (few books)
- local fr: year: 1907 scores -4.25 over 1 novels (few books)
- local fr: year: 1925 scores -4.03 over 1 novels (few books)
- local ja: year: 1912 scores -9.03 over 1 novels (few books)
- local ja: year: 2010 scores -3.73 over 2 novels (few books)
- local zh: year: 1623 scores -3.80 over 1 novels (few books)
- gemini en: year: 1854 scores -2.47 over 1 novels (few books)
- gemini en: year: 1926 scores -2.44 over 2 novels (few books)
- gemini en: year: 1934 scores -2.19 over 1 novels (few books)
- gemini contemporary: bookType: other scores -2.76 over 4 novels
- gemini contemporary: dialogueShare: over 50% scores -4.54 over 3 novels (few books)
- gemini contemporary: person: third scores -7.08 over 3 novels (few books)
- gemini contemporary: quoteStyle: straight scores -2.76 over 4 novels
- gemini contemporary: year: 2004 scores -10.47 over 1 novels (few books)
- gemini contemporary: year: 2005 scores -2.38 over 1 novels (few books)
- gemini de: year: 1924 scores -2.39 over 2 novels (few books)
- gemini es: year: 1891 scores -13.42 over 1 novels (few books)
- gemini es: year: 1906 scores -3.94 over 1 novels (few books)
- gemini es: year: 1907 scores -8.64 over 1 novels (few books)
- gemini fr: dialogueMark: «» scores -15.91 over 9 novels
- gemini fr: dialogueShare: between scores -5.66 over 12 novels
- gemini fr: dialogueShare: under 20% scores -9.88 over 13 novels
- gemini fr: year: 1848 scores -2.76 over 1 novels (few books)
- gemini fr: year: 1865 scores -5.14 over 1 novels (few books)
- gemini fr: year: 1869 scores -8.02 over 1 novels (few books)
- gemini fr: year: 1875 scores -3.33 over 1 novels (few books)
- gemini fr: year: 1894 scores -12.21 over 1 novels (few books)
- gemini fr: year: 1908 scores -11.28 over 1 novels (few books)
- gemini fr: year: 1910 scores -5.30 over 1 novels (few books)
- gemini zh: dialogueMark: "" scores -4.31 over 1 novels (few books)
- gemini zh: dialogueMark: “” scores -6.39 over 2 novels (few books)
- gemini zh: dialogueMark: 「」 scores -4.98 over 9 novels
- gemini zh: dialogueShare: over 50% scores -9.78 over 9 novels
- gemini zh: dialogueShare: under 20% scores -5.76 over 8 novels
- gemini zh: year: 1606 scores -6.96 over 1 novels (few books)
- gemini zh: year: 1695 scores -4.31 over 1 novels (few books)
- gemini zh: year: 1750 scores -8.28 over 1 novels (few books)
- gemini zh: year: 1888 scores -8.75 over 1 novels (few books)
- gemini zh: year: 1907 scores -35.34 over 1 novels (few books)

## local en

Accuracy, unlocated words counted wrong: full 92.07%, compact 94.34%, score +2.27
Accuracy, unlocated words left out: full 92.18%, compact 94.37%, score +2.18
95% interval: +0.66 to +4.19
Fallbacks: 1 of 151 short calls: unknown-speaker 1
Wall time: full 13564 s, compact 3027 s
Time without rate-limit waits, failed tries included: compact 22.3% of full
Output tokens: full 711444, compact 134068 (18.8%); calls that reported none: 0
Text loss (words of the passage the reply does not hold): full 0.12%, compact 0.06%
Lost speakers (named by one format in a passage, not by the other): by compact 15, by full 38
Failed arms: full 0 passages (tries: none), compact 0 passages (tries: none)
Second pass (speech words given another speaker than in the first; not scored): full 3.89%, compact 0.29%

By tag:

| tag | passages | novels | | score | fallbacks | wall time full / compact | output tokens full / compact | text loss full / compact | lost speakers by compact / full | failed full / compact |
|---|---|---|---|---|---|---|---|---|---|---|
| bookType: children's | 26 | 4 |  | +1.93 | 0 of 30: none | 2984 / 634 s | 157733 / 28708 | 0.24% / 0.19% | 5 / 6 | 0 / 0 |
| bookType: crime | 12 | 2 | few books | -0.53 | 0 of 15: none | 1447 / 306 s | 73888 / 13969 | 0.00% / 0.01% | 1 / 1 | 0 / 0 |
| bookType: literary | 81 | 13 |  | +2.88 | 1 of 105: unknown-speaker 1 | 9034 / 2063 s | 475445 / 90650 | 0.10% / 0.03% | 9 / 31 | 0 / 0 |
| bookType: other | 1 | 1 | few books | +0.00 | 0 of 1: none | 99 / 24 s | 4378 / 741 | 0.00% / 0.00% | 0 / 0 | 0 / 0 |
| dialogueShare: between | 41 | 16 |  | +1.80 | 0 of 54: none | 5507 / 1173 s | 291023 / 52748 | 0.07% / 0.05% | 1 / 14 | 0 / 0 |
| dialogueShare: over 50% | 39 | 18 |  | +2.13 | 0 of 48: none | 4563 / 1084 s | 238384 / 49174 | 0.15% / 0.01% | 6 / 5 | 0 / 0 |
| dialogueShare: under 20% | 40 | 16 |  | +4.74 | 1 of 49: unknown-speaker 1 | 3494 / 770 s | 182037 / 32146 | 0.15% / 0.12% | 8 / 19 | 0 / 0 |
| person: first | 12 | 2 | few books | -0.57 | 0 of 15: none | 1767 / 434 s | 91706 / 20790 | 0.40% / 0.01% | 1 / 1 | 0 / 0 |
| person: third | 108 | 18 |  | +2.73 | 1 of 136: unknown-speaker 1 | 11796 / 2593 s | 619738 / 113278 | 0.09% / 0.06% | 14 / 37 | 0 / 0 |
| quoteStyle: british | 40 | 19 |  | +2.28 | 0 of 50: none | 4490 / 983 s | 238837 / 43557 | 0.03% / 0.02% | 5 / 14 | 0 / 0 |
| quoteStyle: curly | 40 | 19 |  | +3.50 | 1 of 50: unknown-speaker 1 | 4642 / 1080 s | 243197 / 48485 | 0.13% / 0.08% | 6 / 13 | 0 / 0 |
| quoteStyle: straight | 40 | 20 |  | +0.98 | 0 of 51: none | 4431 / 965 s | 229410 / 42026 | 0.20% / 0.06% | 4 / 11 | 0 / 0 |
| speakers: 3 to 4 | 41 | 19 |  | +0.68 | 0 of 53: none | 4631 / 1020 s | 244689 / 44987 | 0.08% / 0.03% | 4 / 14 | 0 / 0 |
| speakers: 5 or more | 40 | 19 |  | +2.78 | 1 of 51: unknown-speaker 1 | 5054 / 1186 s | 264616 / 53806 | 0.19% / 0.06% | 7 / 16 | 0 / 0 |
| speakers: up to 2 | 39 | 18 |  | +3.47 | 0 of 47: none | 3878 / 821 s | 202139 / 35275 | 0.09% / 0.08% | 4 / 8 | 0 / 0 |
| year: 1813 | 6 | 1 | few books | +3.62 | 0 of 8: none | 519 / 98 s | 26587 / 3550 | 0.00% / 0.00% | 0 / 1 | 0 / 0 |
| year: 1814 | 6 | 1 | few books | +5.49 | 0 of 8: none | 482 / 97 s | 25232 / 3859 | 0.09% / 0.00% | 1 / 5 | 0 / 0 |
| year: 1815 | 6 | 1 | few books | +4.01 | 0 of 8: none | 702 / 133 s | 36954 / 5836 | 0.02% / 0.00% | 2 / 1 | 0 / 0 |
| year: 1817 | 7 | 1 | few books | +5.58 | 0 of 8: none | 439 / 94 s | 23065 / 3570 | 0.08% / 0.00% | 2 / 0 | 0 / 0 |
| year: 1838 | 6 | 1 | few books | +0.79 | 1 of 8: unknown-speaker 1 | 629 / 231 s | 32566 / 10156 | 0.30% / 0.30% | 2 / 4 | 0 / 0 |
| year: 1854 | 6 | 1 | few books | +3.30 | 0 of 8: none | 608 / 146 s | 32355 / 6414 | 0.06% / 0.01% | 0 / 2 | 0 / 0 |
| year: 1865 | 6 | 1 | few books | +4.91 | 0 of 7: none | 603 / 118 s | 31162 / 5029 | 0.13% / 0.01% | 1 / 1 | 0 / 0 |
| year: 1899 | 6 | 1 | few books | +1.54 | 0 of 8: none | 709 / 148 s | 38339 / 6941 | 0.01% / 0.00% | 0 / 2 | 0 / 0 |
| year: 1902 | 7 | 1 | few books | +6.76 | 0 of 8: none | 683 / 146 s | 36502 / 6457 | 0.00% / 0.00% | 0 / 3 | 0 / 0 |
| year: 1908 | 19 | 3 | few books | +0.10 | 0 of 24: none | 2312 / 471 s | 118747 / 20313 | 0.00% / 0.00% | 0 / 4 | 0 / 0 |
| year: 1920 | 12 | 2 | few books | +3.00 | 0 of 15: none | 1381 / 310 s | 71345 / 14120 | 0.00% / 0.01% | 2 / 6 | 0 / 0 |
| year: 1924 | 6 | 1 | few books | +0.81 | 0 of 8: none | 762 / 172 s | 40370 / 7740 | 0.03% / 0.00% | 1 / 3 | 0 / 0 |
| year: 1926 | 13 | 2 | few books | +1.34 | 0 of 16: none | 2103 / 494 s | 112878 / 24068 | 0.40% / 0.01% | 2 / 2 | 0 / 0 |
| year: 1934 | 6 | 1 | few books | -0.47 | 0 of 9: none | 852 / 200 s | 44180 / 8497 | 0.00% / 0.00% | 0 / 3 | 0 / 0 |
| year: 2008 | 7 | 1 | few books | +0.11 | 0 of 7: none | 680 / 144 s | 36784 / 6777 | 1.06% / 1.00% | 2 / 1 | 0 / 0 |
| year: unpublished | 1 | 1 | few books | +0.00 | 0 of 1: none | 99 / 24 s | 4378 / 741 | 0.00% / 0.00% | 0 / 0 | 0 / 0 |

By book:

| book | passages | novels | | score | fallbacks | wall time full / compact | output tokens full / compact | text loss full / compact | lost speakers by compact / full | failed full / compact |
|---|---|---|---|---|---|---|---|---|---|---|
| coalfall | 1 | 1 |  | +0.00 | 0 of 1: none | 99 / 24 s | 4378 / 741 | 0.00% / 0.00% | 0 / 0 | 0 / 0 |
| pdnc-AHandfulOfDust | 6 | 1 |  | -0.47 | 0 of 9: none | 852 / 200 s | 44180 / 8497 | 0.00% / 0.00% | 0 / 3 | 0 / 0 |
| pdnc-APassageToIndia | 6 | 1 |  | +0.81 | 0 of 8: none | 762 / 172 s | 40370 / 7740 | 0.03% / 0.00% | 1 / 3 | 0 / 0 |
| pdnc-ARoomWithAView | 7 | 1 |  | +0.48 | 0 of 8: none | 873 / 183 s | 45564 / 8272 | 0.00% / 0.01% | 0 / 2 | 0 / 0 |
| pdnc-AlicesAdventuresInWonderland | 6 | 1 |  | +4.91 | 0 of 7: none | 603 / 118 s | 31162 / 5029 | 0.13% / 0.01% | 1 / 1 | 0 / 0 |
| pdnc-AnneOfGreenGables | 6 | 1 |  | -0.20 | 0 of 8: none | 679 / 147 s | 33955 / 5848 | 0.00% / 0.00% | 0 / 2 | 0 / 0 |
| pdnc-Emma | 6 | 1 |  | +4.01 | 0 of 8: none | 702 / 133 s | 36954 / 5836 | 0.02% / 0.00% | 2 / 1 | 0 / 0 |
| pdnc-HardTimes | 6 | 1 |  | +3.30 | 0 of 8: none | 608 / 146 s | 32355 / 6414 | 0.06% / 0.01% | 0 / 2 | 0 / 0 |
| pdnc-MansfieldPark | 6 | 1 |  | +5.49 | 0 of 8: none | 482 / 97 s | 25232 / 3859 | 0.09% / 0.00% | 1 / 5 | 0 / 0 |
| pdnc-OliverTwist | 6 | 1 |  | +0.79 | 1 of 8: unknown-speaker 1 | 629 / 231 s | 32566 / 10156 | 0.30% / 0.30% | 2 / 4 | 0 / 0 |
| pdnc-Persuasion | 7 | 1 |  | +5.58 | 0 of 8: none | 439 / 94 s | 23065 / 3570 | 0.08% / 0.00% | 2 / 0 | 0 / 0 |
| pdnc-PrideAndPrejudice | 6 | 1 |  | +3.62 | 0 of 8: none | 519 / 98 s | 26587 / 3550 | 0.00% / 0.00% | 0 / 1 | 0 / 0 |
| pdnc-TheAgeOfInnocence | 6 | 1 |  | +9.79 | 0 of 8: none | 695 / 144 s | 36685 / 6344 | 0.00% / 0.00% | 1 / 5 | 0 / 0 |
| pdnc-TheAwakening | 6 | 1 |  | +1.54 | 0 of 8: none | 709 / 148 s | 38339 / 6941 | 0.01% / 0.00% | 0 / 2 | 0 / 0 |
| pdnc-TheManWhoWasThursday | 6 | 1 |  | +0.00 | 0 of 8: none | 760 / 141 s | 39228 / 6193 | 0.00% / 0.00% | 0 / 0 | 0 / 0 |
| pdnc-TheMysteriousAffairAtStyles | 6 | 1 |  | -0.89 | 0 of 7: none | 687 / 166 s | 34660 / 7776 | 0.00% / 0.02% | 1 / 1 | 0 / 0 |
| pdnc-TheSportOfTheGods | 7 | 1 |  | +6.76 | 0 of 8: none | 683 / 146 s | 36502 / 6457 | 0.00% / 0.00% | 0 / 3 | 0 / 0 |
| pdnc-TheSunAlsoRises | 6 | 1 |  | -0.22 | 0 of 8: none | 1080 / 269 s | 57046 / 13014 | 0.72% / 0.01% | 0 / 0 | 0 / 0 |
| pdnc-WinnieThePooh | 7 | 1 |  | +3.13 | 0 of 8: none | 1022 / 225 s | 55832 / 11054 | 0.05% / 0.01% | 2 / 2 | 0 / 0 |
| playing-with-fire | 7 | 1 |  | +0.11 | 0 of 7: none | 680 / 144 s | 36784 / 6777 | 1.06% / 1.00% | 2 / 1 | 0 / 0 |

## local contemporary

Accuracy, from the reading cards: score -8.03 (readers' error rate 9.0%, which pulls it towards 0)
95% interval: -28.23 to +1.28
Cards: 50 of 50 disagreements: compact right 9, full right 35, neither 6, unclear 0
Fallbacks: 0 of 25 short calls: none
Wall time: full 2288 s, compact 464 s
Time without rate-limit waits, failed tries included: compact 20.3% of full
Output tokens: full 124528, compact 20323 (16.3%); calls that reported none: 0
Text loss (words of the passage the reply does not hold): full 0.02%, compact 0.00%
Lost speakers (named by one format in a passage, not by the other): by compact 5, by full 4
Failed arms: full 0 passages (tries: none), compact 0 passages (tries: none)

By tag:

| tag | passages | novels | | score | fallbacks | wall time full / compact | output tokens full / compact | text loss full / compact | lost speakers by compact / full | failed full / compact |
|---|---|---|---|---|---|---|---|---|---|---|
| bookType: other | 20 | 4 |  | -8.03 | 0 of 25: none | 2288 / 464 s | 124528 / 20323 | 0.02% / 0.00% | 5 / 4 | 0 / 0 |
| dialogueShare: between | 7 | 4 |  | -14.90 | 0 of 9: none | 881 / 184 s | 47794 / 7728 | 0.07% / 0.00% | 2 / 1 | 0 / 0 |
| dialogueShare: over 50% | 6 | 3 | few books | -6.97 | 0 of 8: none | 759 / 158 s | 41427 / 7219 | 0.00% / 0.00% | 2 / 0 | 0 / 0 |
| dialogueShare: under 20% | 7 | 4 |  | +8.25 | 0 of 8: none | 648 / 122 s | 35307 / 5376 | 0.00% / 0.00% | 1 / 3 | 0 / 0 |
| person: first | 8 | 2 | few books | +0.09 | 0 of 10: none | 910 / 192 s | 49797 / 8031 | 0.06% / 0.00% | 1 / 2 | 0 / 0 |
| person: third | 12 | 3 | few books | -13.02 | 0 of 15: none | 1377 / 272 s | 74731 / 12292 | 0.00% / 0.00% | 4 / 2 | 0 / 0 |
| quoteStyle: straight | 20 | 4 |  | -8.03 | 0 of 25: none | 2288 / 464 s | 124528 / 20323 | 0.02% / 0.00% | 5 / 4 | 0 / 0 |
| year: 2003 | 5 | 1 | few books | -2.55 | 0 of 6: none | 543 / 120 s | 29674 / 4787 | 0.10% / 0.00% | 1 / 1 | 0 / 0 |
| year: 2004 | 5 | 1 | few books | -25.64 | 0 of 6: none | 524 / 109 s | 28588 / 4883 | 0.00% / 0.00% | 2 / 1 | 0 / 0 |
| year: 2005 | 5 | 1 | few books | -0.73 | 0 of 7: none | 704 / 135 s | 38073 / 6234 | 0.00% / 0.00% | 1 / 0 | 0 / 0 |
| year: 2010 | 5 | 1 | few books | +1.87 | 0 of 6: none | 516 / 101 s | 28193 / 4419 | 0.00% / 0.00% | 1 / 2 | 0 / 0 |

By book:

| book | passages | novels | | score | fallbacks | wall time full / compact | output tokens full / compact | text loss full / compact | lost speakers by compact / full | failed full / compact |
|---|---|---|---|---|---|---|---|---|---|---|
| accelerando | 5 | 1 |  | -0.73 | 0 of 7: none | 704 / 135 s | 38073 / 6234 | 0.00% / 0.00% | 1 / 0 | 0 / 0 |
| down-and-out | 5 | 1 |  | -2.55 | 0 of 6: none | 543 / 120 s | 29674 / 4787 | 0.10% / 0.00% | 1 / 1 | 0 / 0 |
| eastern-standard-tribe | 5 | 1 |  | -25.64 | 0 of 6: none | 524 / 109 s | 28588 / 4883 | 0.00% / 0.00% | 2 / 1 | 0 / 0 |
| for-the-win | 5 | 1 |  | +1.87 | 0 of 6: none | 516 / 101 s | 28193 / 4419 | 0.00% / 0.00% | 1 / 2 | 0 / 0 |

## local library

Accuracy, from the reading cards: score +0.11 (readers' error rate 9.0%, which pulls it towards 0)
95% interval: -1.39 to +1.56
Cards: 80 of 100 disagreements: compact right 30, full right 37, neither 12, unclear 1
Fallbacks: 4 of 72 short calls: echo-mismatch 3, unknown-speaker 1
Wall time: full 7945 s, compact 2018 s
Time without rate-limit waits, failed tries included: compact 25.4% of full
Output tokens: full 430327, compact 97943 (22.8%); calls that reported none: 0
Text loss (words of the passage the reply does not hold): full 0.34%, compact 0.32%
Lost speakers (named by one format in a passage, not by the other): by compact 4, by full 10
Failed arms: full 0 passages (tries: none), compact 0 passages (tries: none)

By tag:

| tag | passages | novels | | score | fallbacks | wall time full / compact | output tokens full / compact | text loss full / compact | lost speakers by compact / full | failed full / compact |
|---|---|---|---|---|---|---|---|---|---|---|
| decade: 1980s | 2 | 1 | few books | +10.84 | 0 of 3: none | 325 / 67 s | 17736 / 3209 | 0.43% / 0.43% | 0 / 3 | 0 / 0 |
| decade: 1990s | 9 | 4 |  | -0.36 | 1 of 10: unknown-speaker 1 | 1016 / 292 s | 55060 / 14207 | 0.67% / 0.70% | 0 / 1 | 0 / 0 |
| decade: 2000s | 23 | 10 |  | +0.53 | 0 of 26: none | 2984 / 598 s | 160657 / 27900 | 0.36% / 0.35% | 3 / 4 | 0 / 0 |
| decade: 2010s | 23 | 11 |  | -0.64 | 3 of 30: echo-mismatch 3 | 3315 / 1003 s | 180700 / 50026 | 0.21% / 0.18% | 1 / 2 | 0 / 0 |
| decade: 2020s | 3 | 1 | few books | -0.54 | 0 of 3: none | 305 / 58 s | 16174 / 2601 | 0.31% / 0.31% | 0 / 0 | 0 / 0 |
| dialogueShare: between | 23 | 16 |  | +0.58 | 1 of 28: unknown-speaker 1 | 3069 / 674 s | 166566 / 31946 | 0.32% / 0.29% | 1 / 2 | 0 / 0 |
| dialogueShare: over 50% | 19 | 16 |  | -0.07 | 1 of 21: echo-mismatch 1 | 2611 / 668 s | 139917 / 32588 | 0.41% / 0.41% | 1 / 3 | 0 / 0 |
| dialogueShare: under 20% | 18 | 13 |  | -0.50 | 2 of 23: echo-mismatch 2 | 2265 / 676 s | 123844 / 33409 | 0.30% / 0.28% | 2 / 5 | 0 / 0 |
| famous: no | 52 | 23 |  | +0.16 | 0 of 62: none | 6776 / 1353 s | 366595 / 63428 | 0.33% / 0.30% | 4 / 10 | 0 / 0 |
| famous: yes | 8 | 4 |  | -0.11 | 4 of 10: echo-mismatch 3, unknown-speaker 1 | 1169 / 665 s | 63732 / 34515 | 0.42% / 0.45% | 0 / 0 | 0 / 0 |
| genre: children's | 8 | 3 | few books | +0.47 | 0 of 8: none | 905 / 210 s | 49424 / 10149 | 0.43% / 0.36% | 0 / 1 | 0 / 0 |
| genre: fantasy | 14 | 7 |  | -0.08 | 0 of 19: none | 2189 / 440 s | 117661 / 20845 | 0.29% / 0.26% | 1 / 0 | 0 / 0 |
| genre: humour | 3 | 1 | few books | +0.85 | 0 of 3: none | 466 / 76 s | 25241 / 3617 | 0.00% / 0.00% | 0 / 1 | 0 / 0 |
| genre: literary | 3 | 1 | few books | -1.41 | 0 of 3: none | 310 / 59 s | 16606 / 2669 | 0.14% / 0.00% | 0 / 1 | 0 / 0 |
| genre: paranormal | 9 | 4 |  | -1.53 | 0 of 11: none | 1205 / 236 s | 65415 / 11070 | 0.40% / 0.36% | 1 / 2 | 0 / 0 |
| genre: sf | 9 | 4 |  | +2.45 | 0 of 11: none | 992 / 199 s | 54074 / 9189 | 0.32% / 0.40% | 2 / 5 | 0 / 0 |
| genre: thriller | 6 | 3 | few books | +1.21 | 1 of 7: unknown-speaker 1 | 708 / 233 s | 38221 / 11365 | 0.75% / 0.75% | 0 / 0 | 0 / 0 |
| genre: young adult | 8 | 4 |  | -0.23 | 3 of 10: echo-mismatch 3 | 1171 / 564 s | 63685 / 29039 | 0.25% / 0.25% | 0 / 0 | 0 / 0 |
| person: first | 20 | 10 |  | +0.69 | 3 of 23: echo-mismatch 3 | 2488 / 804 s | 135510 / 40247 | 0.29% / 0.26% | 2 / 4 | 0 / 0 |
| person: third | 40 | 20 |  | -0.12 | 1 of 49: unknown-speaker 1 | 5457 / 1213 s | 294817 / 57696 | 0.37% / 0.36% | 2 / 6 | 0 / 0 |
| quoteStyle: curly | 46 | 21 |  | +0.07 | 3 of 57: echo-mismatch 3 | 6398 / 1610 s | 345918 / 78229 | 0.33% / 0.30% | 1 / 8 | 0 / 0 |
| quoteStyle: single | 2 | 1 | few books | -0.70 | 1 of 2: unknown-speaker 1 | 157 / 121 s | 8740 / 6296 | 0.00% / 0.17% | 0 / 0 | 0 / 0 |
| quoteStyle: straight | 12 | 5 |  | +0.38 | 0 of 13: none | 1389 / 287 s | 75669 / 13418 | 0.42% / 0.43% | 3 / 2 | 0 / 0 |
| speakers: 3 to 4 | 20 | 19 |  | -0.02 | 1 of 25: echo-mismatch 1 | 2795 / 646 s | 151653 / 31549 | 0.34% / 0.31% | 1 / 3 | 0 / 0 |
| speakers: 5 or more | 16 | 15 |  | +0.27 | 2 of 22: echo-mismatch 2 | 2706 / 796 s | 146414 / 39246 | 0.33% / 0.30% | 0 / 3 | 0 / 0 |
| speakers: up to 2 | 24 | 16 |  | +0.05 | 1 of 25: unknown-speaker 1 | 2444 / 575 s | 132260 / 27148 | 0.35% / 0.36% | 3 / 4 | 0 / 0 |

By book:

| book | passages | novels | | score | fallbacks | wall time full / compact | output tokens full / compact | text loss full / compact | lost speakers by compact / full | failed full / compact |
|---|---|---|---|---|---|---|---|---|---|---|
| lib-01 | 2 | 1 |  | -1.23 | 0 of 3: none | 383 / 85 s | 19707 / 4020 | 0.76% / 0.76% | 0 / 0 | 0 / 0 |
| lib-02 | 2 | 1 |  | +0.00 | 0 of 3: none | 386 / 77 s | 21041 / 3649 | 0.26% / 0.23% | 0 / 0 | 0 / 0 |
| lib-03 | 3 | 1 |  | -1.41 | 0 of 3: none | 310 / 59 s | 16606 / 2669 | 0.14% / 0.00% | 0 / 1 | 0 / 0 |
| lib-04 | 3 | 1 |  | +0.85 | 0 of 3: none | 466 / 76 s | 25241 / 3617 | 0.00% / 0.00% | 0 / 1 | 0 / 0 |
| lib-05 | 2 | 1 |  | -0.70 | 1 of 2: unknown-speaker 1 | 157 / 121 s | 8740 / 6296 | 0.00% / 0.17% | 0 / 0 | 0 / 0 |
| lib-06 | 2 | 1 |  | +0.00 | 0 of 2: none | 274 / 51 s | 14832 / 2440 | 0.00% / 0.00% | 0 / 0 | 0 / 0 |
| lib-07 | 2 | 1 |  | +1.66 | 0 of 2: none | 140 / 31 s | 7351 / 1329 | 0.00% / 0.13% | 0 / 1 | 0 / 0 |
| lib-08 | 2 | 1 |  | +0.00 | 0 of 2: none | 250 / 54 s | 13286 / 2535 | 2.73% / 2.54% | 0 / 0 | 0 / 0 |
| lib-09 | 2 | 1 |  | -0.35 | 0 of 3: none | 429 / 81 s | 22809 / 3834 | 0.19% / 0.19% | 0 / 0 | 0 / 0 |
| lib-10 | 3 | 1 |  | -0.54 | 0 of 3: none | 305 / 58 s | 16174 / 2601 | 0.31% / 0.31% | 0 / 0 | 0 / 0 |
| lib-11 | 2 | 1 |  | +0.00 | 0 of 2: none | 299 / 64 s | 15883 / 2910 | 0.43% / 0.43% | 0 / 0 | 0 / 0 |
| lib-12 | 2 | 1 |  | +2.87 | 0 of 3: none | 301 / 58 s | 16195 / 2534 | 0.07% / 0.07% | 0 / 0 | 0 / 0 |
| lib-13 | 2 | 1 |  | +2.22 | 0 of 2: none | 220 / 40 s | 11912 / 1861 | 0.00% / 0.00% | 0 / 0 | 0 / 0 |
| lib-14 | 2 | 1 |  | +0.00 | 0 of 3: none | 384 / 79 s | 21010 / 3828 | 0.84% / 0.84% | 0 / 0 | 0 / 0 |
| lib-15 | 3 | 1 |  | +0.00 | 0 of 3: none | 358 / 72 s | 19567 / 3484 | 0.65% / 0.46% | 0 / 1 | 0 / 0 |
| lib-16 | 3 | 1 |  | -0.75 | 0 of 3: none | 270 / 51 s | 14712 / 2313 | 0.31% / 0.31% | 0 / 0 | 0 / 0 |
| lib-17 | 2 | 1 |  | +0.00 | 0 of 4: none | 380 / 72 s | 20714 / 3430 | 0.10% / 0.10% | 0 / 0 | 0 / 0 |
| lib-18 | 3 | 1 |  | +0.00 | 0 of 3: none | 228 / 43 s | 12559 / 1944 | 0.27% / 0.23% | 2 / 1 | 0 / 0 |
| lib-19 | 2 | 1 |  | +10.84 | 0 of 3: none | 325 / 67 s | 17736 / 3209 | 0.43% / 0.43% | 0 / 3 | 0 / 0 |
| lib-20 | 2 | 1 |  | -2.16 | 0 of 3: none | 270 / 49 s | 14871 / 2208 | 0.22% / 0.22% | 0 / 0 | 0 / 0 |
| lib-21 | 2 | 1 |  | -7.64 | 0 of 2: none | 168 / 35 s | 9255 / 1613 | 0.22% / 0.22% | 1 / 2 | 0 / 0 |
| lib-22 | 2 | 1 |  | +0.00 | 0 of 3: none | 347 / 64 s | 18976 / 3028 | 0.16% / 0.03% | 0 / 0 | 0 / 0 |
| lib-23 | 2 | 1 |  | +1.65 | 0 of 2: none | 277 / 87 s | 15145 / 4352 | 0.29% / 0.29% | 0 / 0 | 0 / 0 |
| lib-24 | 2 | 1 |  | +0.43 | 0 of 3: none | 299 / 58 s | 16428 / 2707 | 0.42% / 0.67% | 0 / 0 | 0 / 0 |
| lib-25 | 2 | 1 |  | +1.15 | 0 of 2: none | 205 / 50 s | 11232 / 2373 | 0.32% / 0.32% | 1 / 0 | 0 / 0 |
| lib-26 | 2 | 1 |  | +0.00 | 0 of 2: none | 185 / 36 s | 10246 / 1678 | 0.39% / 0.06% | 0 / 0 | 0 / 0 |
| lib-27 | 2 | 1 |  | +0.00 | 3 of 3: echo-mismatch 3 | 328 / 400 s | 18099 / 21481 | 0.25% / 0.25% | 0 / 0 | 0 / 0 |

## local de

Accuracy, from the reading cards: score +0.43 (readers' error rate 9.0%, which pulls it towards 0)
95% interval: -4.35 to +3.78
Cards (first half): 67 of 67 disagreements: compact right 37, full right 22, neither 8, unclear 0
Cards (rest): 41 of 41 disagreements: compact right 26, full right 3, neither 12, unclear 0
Fallbacks: 1 of 78 short calls: echo-mismatch 1
Wall time: full 5599 s, compact 1309 s
Time without rate-limit waits, failed tries included: compact 23.4% of full
Output tokens: full 294716, compact 54916 (18.6%); calls that reported none: 0
Text loss (words of the passage the reply does not hold): full 0.07%, compact 0.00%
Lost speakers (named by one format in a passage, not by the other): by compact 5, by full 22
Failed arms: full 0 passages (tries: none), compact 0 passages (tries: none)

By tag:

| tag | passages | novels | | score | fallbacks | wall time full / compact | output tokens full / compact | text loss full / compact | lost speakers by compact / full | failed full / compact |
|---|---|---|---|---|---|---|---|---|---|---|
| dialogueMark: »« | 44 | 11 |  | +1.78 | 0 of 57: none | 4274 / 959 s | 224400 / 39589 | 0.09% / 0.00% | 5 / 17 | 0 / 0 |
| dialogueMark: „“ | 16 | 4 |  | -3.29 | 1 of 21: echo-mismatch 1 | 1325 / 350 s | 70316 / 15327 | 0.01% / 0.00% | 0 / 5 | 0 / 0 |
| dialogueShare: between | 20 | 11 |  | +2.97 | 1 of 28: echo-mismatch 1 | 1896 / 480 s | 100201 / 21318 | 0.02% / 0.00% | 1 / 7 | 0 / 0 |
| dialogueShare: over 50% | 20 | 11 |  | -1.54 | 0 of 25: none | 1860 / 458 s | 97955 / 18938 | 0.03% / 0.00% | 2 / 5 | 0 / 0 |
| dialogueShare: under 20% | 20 | 12 |  | +5.08 | 0 of 25: none | 1843 / 371 s | 96560 / 14660 | 0.16% / 0.00% | 2 / 10 | 0 / 0 |
| year: 1815 | 4 | 1 | few books | -9.35 | 1 of 6: echo-mismatch 1 | 352 / 156 s | 18680 / 7505 | 0.00% / 0.00% | 0 / 3 | 0 / 0 |
| year: 1826 | 4 | 1 | few books | +0.62 | 0 of 5: none | 394 / 85 s | 19165 / 2712 | 0.09% / 0.00% | 2 / 2 | 0 / 0 |
| year: 1854 | 5 | 1 | few books | +0.05 | 0 of 6: none | 319 / 56 s | 16721 / 2003 | 0.00% / 0.00% | 0 / 0 | 0 / 0 |
| year: 1874 | 5 | 1 | few books | -0.50 | 0 of 6: none | 370 / 79 s | 18814 / 3063 | 0.49% / 0.00% | 1 / 3 | 0 / 0 |
| year: 1883 | 4 | 1 | few books | +5.23 | 0 of 5: none | 486 / 115 s | 26059 / 5197 | 0.06% / 0.00% | 1 / 2 | 0 / 0 |
| year: 1900 | 4 | 1 | few books | +15.38 | 0 of 6: none | 492 / 98 s | 26219 / 4309 | 0.02% / 0.00% | 0 / 3 | 0 / 0 |
| year: 1901 | 4 | 1 | few books | +6.34 | 0 of 6: none | 328 / 106 s | 17096 / 3594 | 0.02% / 0.00% | 0 / 2 | 0 / 0 |
| year: 1909 | 5 | 2 | few books | +0.05 | 0 of 6: none | 483 / 107 s | 25825 / 5050 | 0.02% / 0.00% | 0 / 3 | 0 / 0 |
| year: 1915 | 5 | 1 | few books | +0.13 | 0 of 6: none | 476 / 90 s | 25280 / 3626 | 0.10% / 0.00% | 1 / 0 | 0 / 0 |
| year: 1916 | 4 | 1 | few books | -1.03 | 0 of 5: none | 421 / 109 s | 22337 / 5021 | 0.02% / 0.00% | 0 / 0 | 0 / 0 |
| year: 1921 | 4 | 1 | few books | +1.94 | 0 of 6: none | 504 / 112 s | 26884 / 5014 | 0.02% / 0.00% | 0 / 2 | 0 / 0 |
| year: 1924 | 8 | 2 | few books | -0.27 | 0 of 10: none | 630 / 131 s | 33376 / 5450 | 0.02% / 0.00% | 0 / 2 | 0 / 0 |
| year: 1927 | 4 | 1 | few books | +0.74 | 0 of 5: none | 343 / 64 s | 18260 / 2372 | 0.00% / 0.00% | 0 / 0 | 0 / 0 |

By book:

| book | passages | novels | | score | fallbacks | wall time full / compact | output tokens full / compact | text loss full / compact | lost speakers by compact / full | failed full / compact |
|---|---|---|---|---|---|---|---|---|---|---|
| de-24782 | 5 | 1 |  | +0.05 | 0 of 6: none | 319 / 56 s | 16721 / 2003 | 0.00% / 0.00% | 0 / 0 | 0 / 0 |
| de-27220 | 5 | 1 |  | +0.13 | 0 of 6: none | 476 / 90 s | 25280 / 3626 | 0.10% / 0.00% | 1 / 0 | 0 / 0 |
| de-28042 | 5 | 1 |  | -0.50 | 0 of 6: none | 370 / 79 s | 18814 / 3063 | 0.49% / 0.00% | 1 / 3 | 0 / 0 |
| de-34811 | 4 | 1 |  | +6.34 | 0 of 6: none | 328 / 106 s | 17096 / 3594 | 0.02% / 0.00% | 0 / 2 | 0 / 0 |
| de-35312 | 4 | 1 |  | +0.62 | 0 of 5: none | 394 / 85 s | 19165 / 2712 | 0.09% / 0.00% | 2 / 2 | 0 / 0 |
| de-35328 | 4 | 1 |  | -0.10 | 0 of 5: none | 397 / 93 s | 21023 / 4295 | 0.03% / 0.00% | 0 / 1 | 0 / 0 |
| de-50285 | 4 | 1 |  | +1.94 | 0 of 6: none | 504 / 112 s | 26884 / 5014 | 0.02% / 0.00% | 0 / 2 | 0 / 0 |
| de-50528 | 1 | 1 |  | +23.08 | 0 of 1: none | 86 / 14 s | 4802 / 755 | 0.00% / 0.00% | 0 / 2 | 0 / 0 |
| de-64414 | 4 | 1 |  | +5.23 | 0 of 5: none | 486 / 115 s | 26059 / 5197 | 0.06% / 0.00% | 1 / 2 | 0 / 0 |
| de-65661 | 4 | 1 |  | -0.61 | 0 of 5: none | 310 / 71 s | 16589 / 2949 | 0.05% / 0.00% | 0 / 1 | 0 / 0 |
| de-65662 | 4 | 1 |  | +0.21 | 0 of 5: none | 319 / 60 s | 16787 / 2501 | 0.00% / 0.00% | 0 / 1 | 0 / 0 |
| de-75802 | 4 | 1 |  | +0.74 | 0 of 5: none | 343 / 64 s | 18260 / 2372 | 0.00% / 0.00% | 0 / 0 | 0 / 0 |
| de-76360 | 4 | 1 |  | -9.35 | 1 of 6: echo-mismatch 1 | 352 / 156 s | 18680 / 7505 | 0.00% / 0.00% | 0 / 3 | 0 / 0 |
| de-77073 | 4 | 1 |  | -1.03 | 0 of 5: none | 421 / 109 s | 22337 / 5021 | 0.02% / 0.00% | 0 / 0 | 0 / 0 |
| de-78125 | 4 | 1 |  | +15.38 | 0 of 6: none | 492 / 98 s | 26219 / 4309 | 0.02% / 0.00% | 0 / 3 | 0 / 0 |

## local es

Accuracy, from the reading cards: score +0.62 (readers' error rate 9.0%, which pulls it towards 0)
95% interval: -2.10 to +4.04
Cards (first half): 66 of 66 disagreements: compact right 29, full right 24, neither 7, unclear 6
Cards (rest): 55 of 55 disagreements: compact right 21, full right 31, neither 3, unclear 0
Fallbacks: 0 of 75 short calls: none
Wall time: full 6121 s, compact 1304 s
Time without rate-limit waits, failed tries included: compact 21.3% of full
Output tokens: full 319844, compact 54431 (17.0%); calls that reported none: 0
Text loss (words of the passage the reply does not hold): full 0.00%, compact 0.00%
Lost speakers (named by one format in a passage, not by the other): by compact 8, by full 12
Failed arms: full 0 passages (tries: none), compact 0 passages (tries: none)

By tag:

| tag | passages | novels | | score | fallbacks | wall time full / compact | output tokens full / compact | text loss full / compact | lost speakers by compact / full | failed full / compact |
|---|---|---|---|---|---|---|---|---|---|---|
| dialogueMark: dash | 51 | 10 |  | +0.84 | 0 of 64: none | 5268 / 1128 s | 274172 / 47120 | 0.01% / 0.00% | 5 / 7 | 0 / 0 |
| dialogueMark: «» | 9 | 4 |  | -3.44 | 0 of 11: none | 853 / 176 s | 45672 / 7311 | 0.00% / 0.00% | 3 / 5 | 0 / 0 |
| dialogueShare: between | 20 | 9 |  | +1.69 | 0 of 26: none | 2185 / 478 s | 113844 / 20589 | 0.01% / 0.00% | 0 / 2 | 0 / 0 |
| dialogueShare: over 50% | 20 | 8 |  | +0.66 | 0 of 24: none | 1979 / 437 s | 103059 / 18036 | 0.00% / 0.00% | 2 / 2 | 0 / 0 |
| dialogueShare: under 20% | 20 | 9 |  | -2.73 | 0 of 25: none | 1957 / 388 s | 102941 / 15806 | 0.00% / 0.00% | 6 / 8 | 0 / 0 |
| year: 1605 | 6 | 1 | few books | -2.11 | 0 of 7: none | 420 / 100 s | 20860 / 3291 | 0.00% / 0.00% | 0 / 0 | 0 / 0 |
| year: 1884 | 6 | 1 | few books | -0.71 | 0 of 7: none | 642 / 136 s | 34357 / 5955 | 0.03% / 0.00% | 0 / 0 | 0 / 0 |
| year: 1889 | 6 | 1 | few books | +6.33 | 0 of 8: none | 771 / 155 s | 40934 / 6717 | 0.00% / 0.00% | 1 / 0 | 0 / 0 |
| year: 1891 | 6 | 1 | few books | +1.01 | 0 of 7: none | 503 / 119 s | 26615 / 4880 | 0.02% / 0.00% | 0 / 0 | 0 / 0 |
| year: 1898 | 6 | 1 | few books | -3.92 | 0 of 8: none | 521 / 112 s | 27464 / 4434 | 0.00% / 0.00% | 1 / 3 | 0 / 0 |
| year: 1906 | 6 | 1 | few books | +2.52 | 0 of 8: none | 735 / 159 s | 37252 / 6866 | 0.00% / 0.00% | 1 / 2 | 0 / 0 |
| year: 1907 | 6 | 1 | few books | +5.65 | 0 of 8: none | 746 / 152 s | 38435 / 6634 | 0.00% / 0.00% | 0 / 0 | 0 / 0 |
| year: 1908 | 6 | 1 | few books | +0.31 | 0 of 8: none | 750 / 143 s | 38671 / 6202 | 0.00% / 0.00% | 2 / 2 | 0 / 0 |
| year: 1914 | 6 | 1 | few books | -1.31 | 0 of 7: none | 456 / 109 s | 24255 / 4579 | 0.00% / 0.00% | 1 / 3 | 0 / 0 |
| year: 1918 | 6 | 1 | few books | +1.21 | 0 of 7: none | 575 / 119 s | 31001 / 4873 | 0.00% / 0.00% | 2 / 2 | 0 / 0 |

By book:

| book | passages | novels | | score | fallbacks | wall time full / compact | output tokens full / compact | text loss full / compact | lost speakers by compact / full | failed full / compact |
|---|---|---|---|---|---|---|---|---|---|---|
| es-2000 | 6 | 1 |  | -2.11 | 0 of 7: none | 420 / 100 s | 20860 / 3291 | 0.00% / 0.00% | 0 / 0 | 0 / 0 |
| es-23035 | 6 | 1 |  | +1.01 | 0 of 7: none | 503 / 119 s | 26615 / 4880 | 0.02% / 0.00% | 0 / 0 | 0 / 0 |
| es-23236 | 6 | 1 |  | +1.21 | 0 of 7: none | 575 / 119 s | 31001 / 4873 | 0.00% / 0.00% | 2 / 2 | 0 / 0 |
| es-25640 | 6 | 1 |  | -1.31 | 0 of 7: none | 456 / 109 s | 24255 / 4579 | 0.00% / 0.00% | 1 / 3 | 0 / 0 |
| es-25777 | 6 | 1 |  | -0.71 | 0 of 7: none | 642 / 136 s | 34357 / 5955 | 0.03% / 0.00% | 0 / 0 | 0 / 0 |
| es-26655 | 6 | 1 |  | +2.52 | 0 of 8: none | 735 / 159 s | 37252 / 6866 | 0.00% / 0.00% | 1 / 2 | 0 / 0 |
| es-26771 | 6 | 1 |  | +5.65 | 0 of 8: none | 746 / 152 s | 38435 / 6634 | 0.00% / 0.00% | 0 / 0 | 0 / 0 |
| es-26983 | 6 | 1 |  | +0.31 | 0 of 8: none | 750 / 143 s | 38671 / 6202 | 0.00% / 0.00% | 2 / 2 | 0 / 0 |
| es-52597 | 6 | 1 |  | +6.33 | 0 of 8: none | 771 / 155 s | 40934 / 6717 | 0.00% / 0.00% | 1 / 0 | 0 / 0 |
| es-55514 | 6 | 1 |  | -3.92 | 0 of 8: none | 521 / 112 s | 27464 / 4434 | 0.00% / 0.00% | 1 / 3 | 0 / 0 |

## local fr

Accuracy, from the reading cards: score +3.09 (readers' error rate 9.0%, which pulls it towards 0)
95% interval: -1.96 to +9.23
Cards (first half): 80 of 92 disagreements: compact right 45, full right 19, neither 14, unclear 2
Cards (rest): 80 of 88 disagreements: compact right 55, full right 22, neither 3, unclear 0
Fallbacks: 5 of 85 short calls: echo-mismatch 5
Wall time: full 6034 s, compact 1971 s
Time without rate-limit waits, failed tries included: compact 32.7% of full
Output tokens: full 321284, compact 92690 (28.8%); calls that reported none: 0
Text loss (words of the passage the reply does not hold): full 0.06%, compact 0.00%
Lost speakers (named by one format in a passage, not by the other): by compact 5, by full 16
Failed arms: full 0 passages (tries: none), compact 0 passages (tries: none)

By tag:

| tag | passages | novels | | score | fallbacks | wall time full / compact | output tokens full / compact | text loss full / compact | lost speakers by compact / full | failed full / compact |
|---|---|---|---|---|---|---|---|---|---|---|
| dialogueMark: dash | 47 | 14 |  | +3.68 | 5 of 69: echo-mismatch 5 | 5019 / 1766 s | 268015 / 84535 | 0.07% / 0.00% | 5 / 10 | 0 / 0 |
| dialogueMark: «» | 13 | 9 |  | -0.82 | 0 of 16: none | 1016 / 206 s | 53269 / 8155 | 0.01% / 0.00% | 0 / 6 | 0 / 0 |
| dialogueShare: between | 20 | 12 |  | +3.48 | 1 of 32: echo-mismatch 1 | 1833 / 572 s | 98986 / 26186 | 0.03% / 0.00% | 0 / 5 | 0 / 0 |
| dialogueShare: over 50% | 20 | 12 |  | +3.25 | 3 of 27: echo-mismatch 3 | 2172 / 842 s | 113946 / 40892 | 0.11% / 0.00% | 4 / 6 | 0 / 0 |
| dialogueShare: under 20% | 20 | 13 |  | +0.99 | 1 of 26: echo-mismatch 1 | 2029 / 557 s | 108352 / 25612 | 0.04% / 0.00% | 1 / 5 | 0 / 0 |
| year: 1844 | 8 | 2 | few books | -3.64 | 2 of 10: echo-mismatch 2 | 767 / 440 s | 41210 / 22330 | 0.00% / 0.00% | 1 / 2 | 0 / 0 |
| year: 1848 | 5 | 1 | few books | +17.92 | 0 of 6: none | 527 / 165 s | 28383 / 7972 | 0.00% / 0.00% | 0 / 2 | 0 / 0 |
| year: 1864 | 5 | 1 | few books | -0.86 | 0 of 6: none | 528 / 115 s | 28757 / 5194 | 0.02% / 0.00% | 0 / 0 | 0 / 0 |
| year: 1865 | 4 | 1 | few books | +9.76 | 0 of 6: none | 359 / 89 s | 19402 / 3882 | 0.52% / 0.00% | 1 / 1 | 0 / 0 |
| year: 1869 | 4 | 1 | few books | -2.27 | 0 of 5: none | 414 / 94 s | 21884 / 4188 | 0.00% / 0.00% | 1 / 0 | 0 / 0 |
| year: 1870 | 5 | 1 | few books | +10.58 | 3 of 6: echo-mismatch 3 | 510 / 345 s | 27943 / 17454 | 0.02% / 0.00% | 1 / 0 | 0 / 0 |
| year: 1875 | 4 | 1 | few books | +21.09 | 0 of 5: none | 411 / 101 s | 21686 / 4648 | 0.00% / 0.00% | 0 / 0 | 0 / 0 |
| year: 1894 | 4 | 1 | few books | -11.79 | 0 of 5: none | 391 / 79 s | 20158 / 3482 | 0.02% / 0.00% | 0 / 1 | 0 / 0 |
| year: 1907 | 4 | 1 | few books | -4.25 | 0 of 13: none | 424 / 160 s | 22853 / 7052 | 0.09% / 0.00% | 0 / 4 | 0 / 0 |
| year: 1908 | 4 | 1 | few books | +5.64 | 0 of 5: none | 462 / 98 s | 22683 / 4323 | 0.21% / 0.00% | 0 / 2 | 0 / 0 |
| year: 1910 | 4 | 1 | few books | +9.94 | 0 of 5: none | 340 / 83 s | 18206 / 3636 | 0.00% / 0.00% | 1 / 0 | 0 / 0 |
| year: 1913 | 5 | 1 | few books | +6.36 | 0 of 6: none | 303 / 70 s | 15929 / 2694 | 0.00% / 0.00% | 0 / 3 | 0 / 0 |
| year: 1925 | 4 | 1 | few books | -4.03 | 0 of 7: none | 599 / 133 s | 32190 / 5835 | 0.02% / 0.00% | 0 / 1 | 0 / 0 |

By book:

| book | passages | novels | | score | fallbacks | wall time full / compact | output tokens full / compact | text loss full / compact | lost speakers by compact / full | failed full / compact |
|---|---|---|---|---|---|---|---|---|---|---|
| fr-13951 | 4 | 1 |  | -1.15 | 2 of 5: echo-mismatch 2 | 442 / 365 s | 23777 / 19181 | 0.00% / 0.00% | 0 / 2 | 0 / 0 |
| fr-14287 | 4 | 1 |  | +21.09 | 0 of 5: none | 411 / 101 s | 21686 / 4648 | 0.00% / 0.00% | 0 / 0 | 0 / 0 |
| fr-17989 | 4 | 1 |  | -6.98 | 0 of 5: none | 325 / 75 s | 17433 / 3149 | 0.00% / 0.00% | 1 / 0 | 0 / 0 |
| fr-19919 | 4 | 1 |  | -2.27 | 0 of 5: none | 414 / 94 s | 21884 / 4188 | 0.00% / 0.00% | 1 / 0 | 0 / 0 |
| fr-2419 | 5 | 1 |  | +17.92 | 0 of 6: none | 527 / 165 s | 28383 / 7972 | 0.00% / 0.00% | 0 / 2 | 0 / 0 |
| fr-24850 | 4 | 1 |  | -11.79 | 0 of 5: none | 391 / 79 s | 20158 / 3482 | 0.02% / 0.00% | 0 / 1 | 0 / 0 |
| fr-2650 | 5 | 1 |  | +6.36 | 0 of 6: none | 303 / 70 s | 15929 / 2694 | 0.00% / 0.00% | 0 / 3 | 0 / 0 |
| fr-32854 | 4 | 1 |  | -4.25 | 0 of 13: none | 424 / 160 s | 22853 / 7052 | 0.09% / 0.00% | 0 / 4 | 0 / 0 |
| fr-38674 | 4 | 1 |  | +9.76 | 0 of 6: none | 359 / 89 s | 19402 / 3882 | 0.52% / 0.00% | 1 / 1 | 0 / 0 |
| fr-4791 | 5 | 1 |  | -0.86 | 0 of 6: none | 528 / 115 s | 28757 / 5194 | 0.02% / 0.00% | 0 / 0 | 0 / 0 |
| fr-5097 | 5 | 1 |  | +10.58 | 3 of 6: echo-mismatch 3 | 510 / 345 s | 27943 / 17454 | 0.02% / 0.00% | 1 / 0 | 0 / 0 |
| fr-62215 | 4 | 1 |  | +9.94 | 0 of 5: none | 340 / 83 s | 18206 / 3636 | 0.00% / 0.00% | 1 / 0 | 0 / 0 |
| fr-76724 | 4 | 1 |  | +5.64 | 0 of 5: none | 462 / 98 s | 22683 / 4323 | 0.21% / 0.00% | 0 / 2 | 0 / 0 |
| fr-78101 | 4 | 1 |  | -4.03 | 0 of 7: none | 599 / 133 s | 32190 / 5835 | 0.02% / 0.00% | 0 / 1 | 0 / 0 |

## local ja

Accuracy, from the reading cards: score +1.42 (readers' error rate 9.0%, which pulls it towards 0)
95% interval: -4.77 to +8.65
Cards (first half): 80 of 140 disagreements: compact right 26, full right 27, neither 27, unclear 0
Cards (rest): 80 of 127 disagreements: compact right 41, full right 21, neither 18, unclear 0
Fallbacks: 4 of 76 short calls: echo-mismatch 4
Wall time: full 12129 s, compact 4005 s
Time without rate-limit waits, failed tries included: compact 33.0% of full
Output tokens: full 637823, compact 190028 (29.8%); calls that reported none: 0
Text loss (words of the passage the reply does not hold): full 0.02%, compact 0.00%
Lost speakers (named by one format in a passage, not by the other): by compact 13, by full 17
Failed arms: full 0 passages (tries: none), compact 0 passages (tries: none)

By tag:

| tag | passages | novels | | score | fallbacks | wall time full / compact | output tokens full / compact | text loss full / compact | lost speakers by compact / full | failed full / compact |
|---|---|---|---|---|---|---|---|---|---|---|
| dialogueMark: 「」 | 52 | 11 |  | +0.59 | 4 of 67: echo-mismatch 4 | 10368 / 3693 s | 545245 / 175957 | 0.02% / 0.00% | 12 / 12 | 0 / 0 |
| dialogueMark: 『』 | 8 | 3 | few books | +23.68 | 0 of 9: none | 1760 / 312 s | 92578 / 14071 | 0.00% / 0.00% | 1 / 5 | 0 / 0 |
| dialogueShare: between | 21 | 9 |  | +6.71 | 1 of 28: echo-mismatch 1 | 5234 / 1477 s | 274265 / 69423 | 0.03% / 0.00% | 5 / 7 | 0 / 0 |
| dialogueShare: over 50% | 19 | 7 |  | -1.55 | 2 of 24: echo-mismatch 2 | 3595 / 1752 s | 188251 / 84452 | 0.01% / 0.00% | 4 / 4 | 0 / 0 |
| dialogueShare: under 20% | 20 | 8 |  | +1.26 | 1 of 24: echo-mismatch 1 | 3300 / 776 s | 175307 / 36153 | 0.01% / 0.00% | 4 / 6 | 0 / 0 |
| year: 1908 | 18 | 3 | few books | +1.62 | 1 of 21: echo-mismatch 1 | 2899 / 1042 s | 152443 / 49203 | 0.04% / 0.00% | 6 / 6 | 0 / 0 |
| year: 1910 | 1 | 1 | few books | +0.00 | 0 of 1: none | 105 / 20 s | 5775 / 875 | 0.00% / 0.00% | 0 / 0 | 0 / 0 |
| year: 1911 | 6 | 1 | few books | +5.00 | 0 of 6: none | 723 / 150 s | 39304 / 6806 | 0.00% / 0.00% | 0 / 2 | 0 / 0 |
| year: 1912 | 6 | 1 | few books | -9.03 | 0 of 7: none | 949 / 228 s | 49745 / 10330 | 0.01% / 0.00% | 1 / 2 | 0 / 0 |
| year: 1919 | 6 | 1 | few books | +18.88 | 0 of 6: none | 721 / 236 s | 38764 / 11199 | 0.02% / 0.00% | 2 / 0 | 0 / 0 |
| year: 2010 | 8 | 2 | few books | -3.73 | 1 of 12: echo-mismatch 1 | 1905 / 865 s | 100777 / 42591 | 0.01% / 0.00% | 1 / 1 | 0 / 0 |
| year: 2011 | 8 | 2 | few books | +11.88 | 1 of 11: echo-mismatch 1 | 2534 / 617 s | 131126 / 28754 | 0.01% / 0.00% | 2 / 6 | 0 / 0 |
| year: 2012 | 7 | 2 | few books | -0.15 | 1 of 12: echo-mismatch 1 | 2293 / 846 s | 119889 / 40270 | 0.02% / 0.00% | 1 / 0 | 0 / 0 |

By book:

| book | passages | novels | | score | fallbacks | wall time full / compact | output tokens full / compact | text loss full / compact | lost speakers by compact / full | failed full / compact |
|---|---|---|---|---|---|---|---|---|---|---|
| ja-31757 | 6 | 1 |  | +5.00 | 0 of 6: none | 723 / 150 s | 39304 / 6806 | 0.00% / 0.00% | 0 / 2 | 0 / 0 |
| ja-32941 | 6 | 1 |  | +3.70 | 0 of 7: none | 1007 / 416 s | 52365 / 19016 | 0.08% / 0.00% | 2 / 3 | 0 / 0 |
| ja-32978 | 4 | 1 |  | +4.57 | 0 of 6: none | 835 / 183 s | 44875 / 8691 | 0.01% / 0.00% | 1 / 1 | 0 / 0 |
| ja-33307 | 6 | 1 |  | +18.88 | 0 of 6: none | 721 / 236 s | 38764 / 11199 | 0.02% / 0.00% | 2 / 0 | 0 / 0 |
| ja-34013 | 6 | 1 |  | +11.79 | 1 of 7: echo-mismatch 1 | 1029 / 445 s | 54721 / 22645 | 0.00% / 0.00% | 1 / 0 | 0 / 0 |
| ja-34084 | 1 | 1 |  | +0.00 | 0 of 1: none | 105 / 20 s | 5775 / 875 | 0.00% / 0.00% | 0 / 0 | 0 / 0 |
| ja-34158 | 4 | 1 |  | -5.65 | 1 of 6: echo-mismatch 1 | 1070 / 682 s | 55902 / 33900 | 0.01% / 0.00% | 0 / 0 | 0 / 0 |
| ja-35018 | 4 | 1 |  | +20.40 | 0 of 6: none | 1570 / 290 s | 80294 / 13019 | 0.01% / 0.00% | 1 / 5 | 0 / 0 |
| ja-35327 | 6 | 1 |  | -9.98 | 0 of 7: none | 863 / 182 s | 45357 / 7542 | 0.04% / 0.00% | 3 / 3 | 0 / 0 |
| ja-36358 | 4 | 1 |  | +5.06 | 1 of 5: echo-mismatch 1 | 964 / 327 s | 50832 / 15735 | 0.00% / 0.00% | 1 / 1 | 0 / 0 |
| ja-36459 | 6 | 1 |  | -9.03 | 0 of 7: none | 949 / 228 s | 49745 / 10330 | 0.01% / 0.00% | 1 / 2 | 0 / 0 |
| ja-39287 | 4 | 1 |  | -0.23 | 0 of 7: none | 1254 / 290 s | 65496 / 13439 | 0.03% / 0.00% | 1 / 0 | 0 / 0 |
| ja-41325 | 3 | 1 |  | -0.09 | 1 of 5: echo-mismatch 1 | 1039 / 556 s | 54393 / 26831 | 0.02% / 0.00% | 0 / 0 | 0 / 0 |

## local zh

Settled at halfway: the figures are those of the first half.
Accuracy, from the reading cards: score +1.17 (readers' error rate 9.0%, which pulls it towards 0)
95% interval: -0.97 to +4.51
Cards: 80 of 192 disagreements: compact right 43, full right 11, neither 26, unclear 0
Fallbacks: 1 of 40 short calls: truncated 1
Wall time: full 11059 s, compact 2619 s
Time without rate-limit waits, failed tries included: compact 23.7% of full
Output tokens: full 574417, compact 119084 (20.7%); calls that reported none: 0
Text loss (words of the passage the reply does not hold): full 0.32%, compact 0.00%
Lost speakers (named by one format in a passage, not by the other): by compact 2, by full 17
Failed arms: full 0 passages (tries: none), compact 0 passages (tries: none)

By tag:

| tag | passages | novels | | score | fallbacks | wall time full / compact | output tokens full / compact | text loss full / compact | lost speakers by compact / full | failed full / compact |
|---|---|---|---|---|---|---|---|---|---|---|
| dialogueMark: "" | 2 | 1 | few books | +8.29 | 0 of 3: none | 1277 / 182 s | 66979 / 9016 | 0.00% / 0.00% | 0 / 0 | 0 / 0 |
| dialogueMark: “” | 5 | 2 | few books | +2.57 | 0 of 5: none | 819 / 213 s | 43960 / 10588 | 0.00% / 0.00% | 0 / 1 | 0 / 0 |
| dialogueMark: 「」 | 23 | 9 |  | +0.36 | 1 of 32: truncated 1 | 8962 / 2223 s | 463478 / 99480 | 0.40% / 0.00% | 2 / 16 | 0 / 0 |
| dialogueShare: between | 9 | 8 |  | +4.79 | 0 of 11: none | 3416 / 593 s | 181028 / 28335 | 1.10% / 0.00% | 1 / 6 | 0 / 0 |
| dialogueShare: over 50% | 14 | 9 |  | -0.85 | 1 of 21: truncated 1 | 5240 / 1374 s | 272642 / 62357 | 0.00% / 0.00% | 0 / 6 | 0 / 0 |
| dialogueShare: under 20% | 7 | 4 |  | +9.56 | 0 of 8: none | 2403 / 651 s | 120747 / 28392 | 0.00% / 0.00% | 1 / 5 | 0 / 0 |
| year: 1522 | 2 | 1 | few books | -1.53 | 1 of 6: truncated 1 | 1469 / 505 s | 76479 / 21557 | 0.00% / 0.00% | 0 / 0 | 0 / 0 |
| year: 1589 | 2 | 1 | few books | +0.18 | 0 of 3: none | 1365 / 305 s | 70452 / 14369 | 0.00% / 0.00% | 0 / 1 | 0 / 0 |
| year: 1592 | 2 | 1 | few books | +2.88 | 0 of 3: none | 1364 / 227 s | 72160 / 10670 | 3.26% / 0.00% | 1 / 1 | 0 / 0 |
| year: 1605 | 3 | 1 | few books | +0.00 | 0 of 3: none | 497 / 120 s | 26664 / 5011 | 0.00% / 0.00% | 0 / 2 | 0 / 0 |
| year: 1606 | 3 | 1 | few books | +0.00 | 0 of 3: none | 514 / 125 s | 27937 / 6076 | 0.00% / 0.00% | 0 / 2 | 0 / 0 |
| year: 1623 | 3 | 1 | few books | -3.80 | 0 of 3: none | 497 / 89 s | 27178 / 4361 | 0.00% / 0.00% | 0 / 1 | 0 / 0 |
| year: 1695 | 2 | 1 | few books | +8.29 | 0 of 3: none | 1277 / 182 s | 66979 / 9016 | 0.00% / 0.00% | 0 / 0 | 0 / 0 |
| year: 1750 | 3 | 1 | few books | +4.33 | 0 of 3: none | 506 / 150 s | 26780 / 7579 | 0.00% / 0.00% | 0 / 1 | 0 / 0 |
| year: 1888 | 3 | 1 | few books | +2.72 | 0 of 4: none | 1834 / 511 s | 90203 / 21809 | 0.01% / 0.00% | 0 / 2 | 0 / 0 |
| year: 1905 | 2 | 1 | few books | +41.68 | 0 of 2: none | 233 / 47 s | 12651 / 2133 | 0.00% / 0.00% | 1 / 2 | 0 / 0 |
| year: 1907 | 3 | 1 | few books | -0.59 | 0 of 5: none | 1189 / 294 s | 59754 / 13494 | 0.00% / 0.00% | 0 / 5 | 0 / 0 |
| year: 1912 | 2 | 1 | few books | +0.00 | 0 of 2: none | 313 / 63 s | 17180 / 3009 | 0.00% / 0.00% | 0 / 0 | 0 / 0 |

By book:

| book | passages | novels | | score | fallbacks | wall time full / compact | output tokens full / compact | text loss full / compact | lost speakers by compact / full | failed full / compact |
|---|---|---|---|---|---|---|---|---|---|---|
| zh-23835 | 2 | 1 |  | +8.29 | 0 of 3: none | 1277 / 182 s | 66979 / 9016 | 0.00% / 0.00% | 0 / 0 | 0 / 0 |
| zh-23838 | 3 | 1 |  | +0.00 | 0 of 3: none | 514 / 125 s | 27937 / 6076 | 0.00% / 0.00% | 0 / 2 | 0 / 0 |
| zh-23863 | 2 | 1 |  | +0.18 | 0 of 3: none | 1365 / 305 s | 70452 / 14369 | 0.00% / 0.00% | 0 / 1 | 0 / 0 |
| zh-23910 | 3 | 1 |  | +0.00 | 0 of 3: none | 497 / 120 s | 26664 / 5011 | 0.00% / 0.00% | 0 / 2 | 0 / 0 |
| zh-23950 | 2 | 1 |  | -1.53 | 1 of 6: truncated 1 | 1469 / 505 s | 76479 / 21557 | 0.00% / 0.00% | 0 / 0 | 0 / 0 |
| zh-23962 | 2 | 1 |  | +2.88 | 0 of 3: none | 1364 / 227 s | 72160 / 10670 | 3.26% / 0.00% | 1 / 1 | 0 / 0 |
| zh-24029 | 3 | 1 |  | -0.59 | 0 of 5: none | 1189 / 294 s | 59754 / 13494 | 0.00% / 0.00% | 0 / 5 | 0 / 0 |
| zh-24032 | 3 | 1 |  | +4.33 | 0 of 3: none | 506 / 150 s | 26780 / 7579 | 0.00% / 0.00% | 0 / 1 | 0 / 0 |
| zh-24231 | 3 | 1 |  | -3.80 | 0 of 3: none | 497 / 89 s | 27178 / 4361 | 0.00% / 0.00% | 0 / 1 | 0 / 0 |
| zh-25128 | 2 | 1 |  | +41.68 | 0 of 2: none | 233 / 47 s | 12651 / 2133 | 0.00% / 0.00% | 1 / 2 | 0 / 0 |
| zh-25187 | 3 | 1 |  | +2.72 | 0 of 4: none | 1834 / 511 s | 90203 / 21809 | 0.01% / 0.00% | 0 / 2 | 0 / 0 |
| zh-25521 | 2 | 1 |  | +0.00 | 0 of 2: none | 313 / 63 s | 17180 / 3009 | 0.00% / 0.00% | 0 / 0 | 0 / 0 |

## gemini en

Settled at halfway: the figures are those of the first half.
Accuracy, unlocated words counted wrong: full 94.32%, compact 95.10%, score +0.77
Accuracy, unlocated words left out: full 94.35%, compact 95.13%, score +0.77
95% interval: -1.19 to +2.93
Fallbacks: 0 of 76 short calls: none
Wall time: full 1348 s, compact 298 s
Time without rate-limit waits, failed tries included: compact 21.3% of full
Output tokens: full 407390, compact 64385 (15.8%); calls that reported none: 0
Text loss (words of the passage the reply does not hold): full 0.03%, compact 0.02%
Lost speakers (named by one format in a passage, not by the other): by compact 11, by full 22
Failed arms: full 0 passages (tries: none), compact 0 passages (tries: none)

By tag:

| tag | passages | novels | | score | fallbacks | wall time full / compact | output tokens full / compact | text loss full / compact | lost speakers by compact / full | failed full / compact |
|---|---|---|---|---|---|---|---|---|---|---|
| bookType: children's | 12 | 4 |  | -0.74 | 0 of 16: none | 320 / 81 s | 97635 / 16771 | 0.10% / 0.07% | 2 / 4 | 0 / 0 |
| bookType: crime | 6 | 2 | few books | +0.00 | 0 of 7: none | 108 / 27 s | 33579 / 6658 | 0.00% / 0.02% | 0 / 2 | 0 / 0 |
| bookType: literary | 41 | 13 |  | +1.43 | 0 of 52: none | 904 / 187 s | 271439 / 40269 | 0.02% / 0.01% | 9 / 16 | 0 / 0 |
| bookType: other | 1 | 1 | few books | +0.00 | 0 of 1: none | 16 / 3 s | 4737 / 687 | 0.00% / 0.00% | 0 / 0 | 0 / 0 |
| dialogueShare: between | 22 | 14 |  | +0.48 | 0 of 32: none | 650 / 130 s | 195605 / 30730 | 0.05% / 0.03% | 2 / 10 | 0 / 0 |
| dialogueShare: over 50% | 18 | 13 |  | +1.54 | 0 of 21: none | 393 / 94 s | 120918 / 21350 | 0.01% / 0.01% | 3 / 3 | 0 / 0 |
| dialogueShare: under 20% | 20 | 12 |  | -1.98 | 0 of 23: none | 305 / 75 s | 90867 / 12305 | 0.02% / 0.01% | 6 / 9 | 0 / 0 |
| person: first | 7 | 2 | few books | -1.16 | 0 of 9: none | 220 / 48 s | 68128 / 13267 | 0.02% / 0.02% | 1 / 3 | 0 / 0 |
| person: third | 53 | 18 |  | +1.19 | 0 of 67: none | 1127 / 250 s | 339262 / 51118 | 0.03% / 0.02% | 10 / 19 | 0 / 0 |
| quoteStyle: british | 24 | 18 |  | -0.44 | 0 of 29: none | 588 / 134 s | 179784 / 29031 | 0.06% / 0.04% | 2 / 8 | 0 / 0 |
| quoteStyle: curly | 17 | 14 |  | +3.14 | 0 of 23: none | 372 / 77 s | 108684 / 16839 | 0.02% / 0.01% | 3 / 4 | 0 / 0 |
| quoteStyle: straight | 19 | 16 |  | -0.68 | 0 of 24: none | 387 / 88 s | 118922 / 18515 | 0.01% / 0.00% | 6 / 10 | 0 / 0 |
| speakers: 3 to 4 | 24 | 16 |  | +1.44 | 0 of 33: none | 592 / 118 s | 180512 / 26410 | 0.02% / 0.02% | 6 / 10 | 0 / 0 |
| speakers: 5 or more | 19 | 15 |  | -1.18 | 0 of 24: none | 467 / 106 s | 140812 / 24008 | 0.06% / 0.02% | 5 / 6 | 0 / 0 |
| speakers: up to 2 | 17 | 14 |  | +1.83 | 0 of 19: none | 289 / 74 s | 86066 / 13967 | 0.01% / 0.02% | 0 / 6 | 0 / 0 |
| year: 1813 | 3 | 1 | few books | +1.39 | 0 of 5: none | 49 / 13 s | 14026 / 1567 | 0.00% / 0.00% | 1 / 2 | 0 / 0 |
| year: 1814 | 3 | 1 | few books | -1.13 | 0 of 3: none | 32 / 6 s | 10391 / 1327 | 0.00% / 0.00% | 2 / 2 | 0 / 0 |
| year: 1815 | 3 | 1 | few books | +5.45 | 0 of 4: none | 49 / 11 s | 15361 / 2092 | 0.02% / 0.00% | 0 / 0 | 0 / 0 |
| year: 1817 | 3 | 1 | few books | -0.53 | 0 of 3: none | 40 / 6 s | 9707 / 1185 | 0.07% / 0.00% | 0 / 0 | 0 / 0 |
| year: 1838 | 3 | 1 | few books | +3.34 | 0 of 3: none | 45 / 11 s | 13699 / 2114 | 0.00% / 0.00% | 0 / 1 | 0 / 0 |
| year: 1854 | 4 | 1 | few books | -2.47 | 0 of 4: none | 56 / 11 s | 17089 / 2374 | 0.00% / 0.03% | 2 / 2 | 0 / 0 |
| year: 1865 | 3 | 1 | few books | -0.37 | 0 of 4: none | 61 / 13 s | 18891 / 2757 | 0.00% / 0.02% | 0 / 1 | 0 / 0 |
| year: 1899 | 3 | 1 | few books | -0.13 | 0 of 4: none | 114 / 17 s | 34261 / 3721 | 0.02% / 0.00% | 0 / 0 | 0 / 0 |
| year: 1902 | 3 | 1 | few books | +7.50 | 0 of 4: none | 67 / 22 s | 21100 / 3312 | 0.00% / 0.00% | 0 / 1 | 0 / 0 |
| year: 1908 | 9 | 3 | few books | +0.22 | 0 of 13: none | 228 / 55 s | 66105 / 10004 | 0.00% / 0.01% | 0 / 5 | 0 / 0 |
| year: 1920 | 6 | 2 | few books | +0.11 | 0 of 6: none | 101 / 26 s | 31796 / 6754 | 0.04% / 0.02% | 1 / 2 | 0 / 0 |
| year: 1924 | 3 | 1 | few books | +6.12 | 0 of 4: none | 71 / 15 s | 22134 / 3770 | 0.00% / 0.00% | 1 / 1 | 0 / 0 |
| year: 1926 | 7 | 2 | few books | -2.44 | 0 of 10: none | 291 / 58 s | 88869 / 15401 | 0.09% / 0.02% | 2 / 3 | 0 / 0 |
| year: 1934 | 3 | 1 | few books | -2.19 | 0 of 5: none | 75 / 15 s | 22597 / 3562 | 0.00% / 0.00% | 1 / 2 | 0 / 0 |
| year: 2008 | 3 | 1 | few books | +0.23 | 0 of 3: none | 53 / 15 s | 16627 / 3758 | 0.39% / 0.39% | 1 / 0 | 0 / 0 |
| year: unpublished | 1 | 1 | few books | +0.00 | 0 of 1: none | 16 / 3 s | 4737 / 687 | 0.00% / 0.00% | 0 / 0 | 0 / 0 |

By book:

| book | passages | novels | | score | fallbacks | wall time full / compact | output tokens full / compact | text loss full / compact | lost speakers by compact / full | failed full / compact |
|---|---|---|---|---|---|---|---|---|---|---|
| coalfall | 1 | 1 |  | +0.00 | 0 of 1: none | 16 / 3 s | 4737 / 687 | 0.00% / 0.00% | 0 / 0 | 0 / 0 |
| pdnc-AHandfulOfDust | 3 | 1 |  | -2.19 | 0 of 5: none | 75 / 15 s | 22597 / 3562 | 0.00% / 0.00% | 1 / 2 | 0 / 0 |
| pdnc-APassageToIndia | 3 | 1 |  | +6.12 | 0 of 4: none | 71 / 15 s | 22134 / 3770 | 0.00% / 0.00% | 1 / 1 | 0 / 0 |
| pdnc-ARoomWithAView | 3 | 1 |  | +0.00 | 0 of 4: none | 85 / 16 s | 23474 / 3814 | 0.00% / 0.03% | 0 / 2 | 0 / 0 |
| pdnc-AlicesAdventuresInWonderland | 3 | 1 |  | -0.37 | 0 of 4: none | 61 / 13 s | 18891 / 2757 | 0.00% / 0.02% | 0 / 1 | 0 / 0 |
| pdnc-AnneOfGreenGables | 3 | 1 |  | +0.38 | 0 of 5: none | 85 / 27 s | 25214 / 3827 | 0.00% / 0.00% | 0 / 2 | 0 / 0 |
| pdnc-Emma | 3 | 1 |  | +5.45 | 0 of 4: none | 49 / 11 s | 15361 / 2092 | 0.02% / 0.00% | 0 / 0 | 0 / 0 |
| pdnc-HardTimes | 4 | 1 |  | -2.47 | 0 of 4: none | 56 / 11 s | 17089 / 2374 | 0.00% / 0.03% | 2 / 2 | 0 / 0 |
| pdnc-MansfieldPark | 3 | 1 |  | -1.13 | 0 of 3: none | 32 / 6 s | 10391 / 1327 | 0.00% / 0.00% | 2 / 2 | 0 / 0 |
| pdnc-OliverTwist | 3 | 1 |  | +3.34 | 0 of 3: none | 45 / 11 s | 13699 / 2114 | 0.00% / 0.00% | 0 / 1 | 0 / 0 |
| pdnc-Persuasion | 3 | 1 |  | -0.53 | 0 of 3: none | 40 / 6 s | 9707 / 1185 | 0.07% / 0.00% | 0 / 0 | 0 / 0 |
| pdnc-PrideAndPrejudice | 3 | 1 |  | +1.39 | 0 of 5: none | 49 / 13 s | 14026 / 1567 | 0.00% / 0.00% | 1 / 2 | 0 / 0 |
| pdnc-TheAgeOfInnocence | 3 | 1 |  | +0.33 | 0 of 3: none | 50 / 10 s | 15634 / 2459 | 0.07% / 0.00% | 1 / 1 | 0 / 0 |
| pdnc-TheAwakening | 3 | 1 |  | -0.13 | 0 of 4: none | 114 / 17 s | 34261 / 3721 | 0.02% / 0.00% | 0 / 0 | 0 / 0 |
| pdnc-TheManWhoWasThursday | 3 | 1 |  | +0.00 | 0 of 4: none | 57 / 11 s | 17417 / 2363 | 0.00% / 0.00% | 0 / 1 | 0 / 0 |
| pdnc-TheMysteriousAffairAtStyles | 3 | 1 |  | +0.00 | 0 of 3: none | 51 / 16 s | 16162 / 4295 | 0.00% / 0.04% | 0 / 1 | 0 / 0 |
| pdnc-TheSportOfTheGods | 3 | 1 |  | +7.50 | 0 of 4: none | 67 / 22 s | 21100 / 3312 | 0.00% / 0.00% | 0 / 1 | 0 / 0 |
| pdnc-TheSunAlsoRises | 4 | 1 |  | -1.91 | 0 of 6: none | 170 / 32 s | 51966 / 8972 | 0.03% / 0.02% | 1 / 2 | 0 / 0 |
| pdnc-WinnieThePooh | 3 | 1 |  | -3.39 | 0 of 4: none | 121 / 25 s | 36903 / 6429 | 0.17% / 0.02% | 1 / 1 | 0 / 0 |
| playing-with-fire | 3 | 1 |  | +0.23 | 0 of 3: none | 53 / 15 s | 16627 / 3758 | 0.39% / 0.39% | 1 / 0 | 0 / 0 |

## gemini contemporary

Accuracy, from the reading cards: score -2.76 (readers' error rate 9.0%, which pulls it towards 0)
95% interval: -15.03 to +7.24
Cards: 64 of 64 disagreements: compact right 18, full right 31, neither 15, unclear 0
Fallbacks: 0 of 25 short calls: none
Wall time: full 521 s, compact 133 s
Time without rate-limit waits, failed tries included: compact 23.4% of full
Output tokens: full 136627, compact 19348 (14.2%); calls that reported none: 0
Text loss (words of the passage the reply does not hold): full 0.07%, compact 0.00%
Lost speakers (named by one format in a passage, not by the other): by compact 7, by full 5
Failed arms: full 0 passages (tries: none), compact 0 passages (tries: none)

By tag:

| tag | passages | novels | | score | fallbacks | wall time full / compact | output tokens full / compact | text loss full / compact | lost speakers by compact / full | failed full / compact |
|---|---|---|---|---|---|---|---|---|---|---|
| bookType: other | 20 | 4 |  | -2.76 | 0 of 25: none | 521 / 133 s | 136627 / 19348 | 0.07% / 0.00% | 7 / 5 | 0 / 0 |
| dialogueShare: between | 7 | 4 |  | -1.92 | 0 of 9: none | 195 / 38 s | 48344 / 6751 | 0.02% / 0.00% | 2 / 2 | 0 / 0 |
| dialogueShare: over 50% | 6 | 3 | few books | -4.54 | 0 of 8: none | 169 / 61 s | 48047 / 8061 | 0.15% / 0.00% | 4 / 1 | 0 / 0 |
| dialogueShare: under 20% | 7 | 4 |  | +5.54 | 0 of 8: none | 156 / 34 s | 40236 / 4536 | 0.03% / 0.00% | 1 / 2 | 0 / 0 |
| person: first | 8 | 2 | few books | +4.28 | 0 of 10: none | 195 / 46 s | 53289 / 7092 | 0.02% / 0.00% | 3 / 2 | 0 / 0 |
| person: third | 12 | 3 | few books | -7.08 | 0 of 15: none | 325 / 87 s | 83338 / 12256 | 0.10% / 0.00% | 4 / 3 | 0 / 0 |
| quoteStyle: straight | 20 | 4 |  | -2.76 | 0 of 25: none | 521 / 133 s | 136627 / 19348 | 0.07% / 0.00% | 7 / 5 | 0 / 0 |
| year: 2003 | 5 | 1 | few books | +4.10 | 0 of 6: none | 117 / 28 s | 31818 / 4041 | 0.03% / 0.00% | 3 / 2 | 0 / 0 |
| year: 2004 | 5 | 1 | few books | -10.47 | 0 of 6: none | 133 / 27 s | 32096 / 4453 | 0.00% / 0.00% | 1 / 0 | 0 / 0 |
| year: 2005 | 5 | 1 | few books | -2.38 | 0 of 7: none | 138 / 54 s | 39145 / 7114 | 0.17% / 0.00% | 2 / 1 | 0 / 0 |
| year: 2010 | 5 | 1 | few books | +3.12 | 0 of 6: none | 133 / 23 s | 33568 / 3740 | 0.03% / 0.00% | 1 / 2 | 0 / 0 |

By book:

| book | passages | novels | | score | fallbacks | wall time full / compact | output tokens full / compact | text loss full / compact | lost speakers by compact / full | failed full / compact |
|---|---|---|---|---|---|---|---|---|---|---|
| accelerando | 5 | 1 |  | -2.38 | 0 of 7: none | 138 / 54 s | 39145 / 7114 | 0.17% / 0.00% | 2 / 1 | 0 / 0 |
| down-and-out | 5 | 1 |  | +4.10 | 0 of 6: none | 117 / 28 s | 31818 / 4041 | 0.03% / 0.00% | 3 / 2 | 0 / 0 |
| eastern-standard-tribe | 5 | 1 |  | -10.47 | 0 of 6: none | 133 / 27 s | 32096 / 4453 | 0.00% / 0.00% | 1 / 0 | 0 / 0 |
| for-the-win | 5 | 1 |  | +3.12 | 0 of 6: none | 133 / 23 s | 33568 / 3740 | 0.03% / 0.00% | 1 / 2 | 0 / 0 |

## gemini de

Accuracy, from the reading cards: score +1.99 (readers' error rate 9.0%, which pulls it towards 0)
95% interval: -1.62 to +6.44
Cards (first half): 70 of 70 disagreements: compact right 35, full right 28, neither 7, unclear 0
Cards (rest): 69 of 69 disagreements: compact right 30, full right 18, neither 20, unclear 1
Fallbacks: 3 of 78 short calls: invalid-output 3
Wall time: full 1337 s, compact 509 s
Time without rate-limit waits, failed tries included: compact 37.3% of full
Output tokens: full 345646, compact 97251 (28.1%); calls that reported none: 0
Text loss (words of the passage the reply does not hold): full 0.13%, compact 0.01%
Lost speakers (named by one format in a passage, not by the other): by compact 15, by full 25
Failed arms: full 0 passages (tries: none), compact 0 passages (tries: none)

By tag:

| tag | passages | novels | | score | fallbacks | wall time full / compact | output tokens full / compact | text loss full / compact | lost speakers by compact / full | failed full / compact |
|---|---|---|---|---|---|---|---|---|---|---|
| dialogueMark: »« | 44 | 11 |  | +1.20 | 3 of 57: invalid-output 3 | 1001 / 417 s | 268165 / 83062 | 0.12% / 0.02% | 13 / 21 | 0 / 0 |
| dialogueMark: „“ | 16 | 4 |  | +4.16 | 0 of 21: none | 336 / 92 s | 77481 / 14189 | 0.17% / 0.00% | 2 / 4 | 0 / 0 |
| dialogueShare: between | 20 | 11 |  | +1.56 | 0 of 28: none | 445 / 140 s | 117590 / 23308 | 0.22% / 0.00% | 7 / 10 | 0 / 0 |
| dialogueShare: over 50% | 20 | 11 |  | +1.95 | 2 of 25: invalid-output 2 | 449 / 248 s | 121266 / 51405 | 0.10% / 0.04% | 3 / 6 | 0 / 0 |
| dialogueShare: under 20% | 20 | 12 |  | +4.01 | 1 of 25: invalid-output 1 | 443 / 121 s | 106790 / 22538 | 0.07% / 0.00% | 5 / 9 | 0 / 0 |
| year: 1815 | 4 | 1 | few books | -0.61 | 0 of 6: none | 87 / 32 s | 21181 / 5123 | 0.04% / 0.00% | 1 / 1 | 0 / 0 |
| year: 1826 | 4 | 1 | few books | +0.62 | 0 of 5: none | 88 / 15 s | 23716 / 2505 | 0.11% / 0.00% | 2 / 0 | 0 / 0 |
| year: 1854 | 5 | 1 | few books | +0.05 | 1 of 6: invalid-output 1 | 66 / 36 s | 16545 / 8045 | 0.02% / 0.05% | 1 / 1 | 0 / 0 |
| year: 1874 | 5 | 1 | few books | +8.26 | 0 of 6: none | 82 / 38 s | 23034 / 5037 | 0.11% / 0.00% | 2 / 6 | 0 / 0 |
| year: 1883 | 4 | 1 | few books | +0.61 | 1 of 5: invalid-output 1 | 112 / 120 s | 30172 / 26147 | 0.13% / 0.13% | 0 / 0 | 0 / 0 |
| year: 1900 | 4 | 1 | few books | +7.05 | 1 of 6: invalid-output 1 | 89 / 40 s | 26000 / 8849 | 0.02% / 0.00% | 1 / 3 | 0 / 0 |
| year: 1901 | 4 | 1 | few books | -1.65 | 0 of 6: none | 91 / 27 s | 25734 / 4275 | 0.07% / 0.00% | 1 / 2 | 0 / 0 |
| year: 1909 | 5 | 2 | few books | +0.15 | 0 of 6: none | 115 / 51 s | 28410 / 10828 | 0.22% / 0.00% | 0 / 2 | 0 / 0 |
| year: 1915 | 5 | 1 | few books | +0.32 | 0 of 6: none | 118 / 30 s | 34271 / 3120 | 0.29% / 0.00% | 1 / 2 | 0 / 0 |
| year: 1916 | 4 | 1 | few books | -0.34 | 0 of 5: none | 88 / 30 s | 25974 / 7611 | 0.02% / 0.00% | 2 / 2 | 0 / 0 |
| year: 1921 | 4 | 1 | few books | -0.14 | 0 of 6: none | 153 / 32 s | 34309 / 6645 | 0.14% / 0.00% | 3 / 3 | 0 / 0 |
| year: 1924 | 8 | 2 | few books | -2.39 | 0 of 10: none | 189 / 45 s | 39049 / 6963 | 0.28% / 0.00% | 0 / 0 | 0 / 0 |
| year: 1927 | 4 | 1 | few books | +18.87 | 0 of 5: none | 61 / 15 s | 17251 / 2103 | 0.07% / 0.00% | 1 / 3 | 0 / 0 |

By book:

| book | passages | novels | | score | fallbacks | wall time full / compact | output tokens full / compact | text loss full / compact | lost speakers by compact / full | failed full / compact |
|---|---|---|---|---|---|---|---|---|---|---|
| de-24782 | 5 | 1 |  | +0.05 | 1 of 6: invalid-output 1 | 66 / 36 s | 16545 / 8045 | 0.02% / 0.05% | 1 / 1 | 0 / 0 |
| de-27220 | 5 | 1 |  | +0.32 | 0 of 6: none | 118 / 30 s | 34271 / 3120 | 0.29% / 0.00% | 1 / 2 | 0 / 0 |
| de-28042 | 5 | 1 |  | +8.26 | 0 of 6: none | 82 / 38 s | 23034 / 5037 | 0.11% / 0.00% | 2 / 6 | 0 / 0 |
| de-34811 | 4 | 1 |  | -1.65 | 0 of 6: none | 91 / 27 s | 25734 / 4275 | 0.07% / 0.00% | 1 / 2 | 0 / 0 |
| de-35312 | 4 | 1 |  | +0.62 | 0 of 5: none | 88 / 15 s | 23716 / 2505 | 0.11% / 0.00% | 2 / 0 | 0 / 0 |
| de-35328 | 4 | 1 |  | -0.10 | 0 of 5: none | 96 / 33 s | 23508 / 5616 | 0.24% / 0.00% | 0 / 1 | 0 / 0 |
| de-50285 | 4 | 1 |  | -0.14 | 0 of 6: none | 153 / 32 s | 34309 / 6645 | 0.14% / 0.00% | 3 / 3 | 0 / 0 |
| de-50528 | 1 | 1 |  | +38.46 | 0 of 1: none | 19 / 18 s | 4902 / 5212 | 0.12% / 0.00% | 0 / 1 | 0 / 0 |
| de-64414 | 4 | 1 |  | +0.61 | 1 of 5: invalid-output 1 | 112 / 120 s | 30172 / 26147 | 0.13% / 0.13% | 0 / 0 | 0 / 0 |
| de-65661 | 4 | 1 |  | -5.28 | 0 of 5: none | 90 / 25 s | 19293 / 3772 | 0.53% / 0.00% | 0 / 0 | 0 / 0 |
| de-65662 | 4 | 1 |  | +1.57 | 0 of 5: none | 98 / 20 s | 19756 / 3191 | 0.05% / 0.00% | 0 / 0 | 0 / 0 |
| de-75802 | 4 | 1 |  | +18.87 | 0 of 5: none | 61 / 15 s | 17251 / 2103 | 0.07% / 0.00% | 1 / 3 | 0 / 0 |
| de-76360 | 4 | 1 |  | -0.61 | 0 of 6: none | 87 / 32 s | 21181 / 5123 | 0.04% / 0.00% | 1 / 1 | 0 / 0 |
| de-77073 | 4 | 1 |  | -0.34 | 0 of 5: none | 88 / 30 s | 25974 / 7611 | 0.02% / 0.00% | 2 / 2 | 0 / 0 |
| de-78125 | 4 | 1 |  | +7.05 | 1 of 6: invalid-output 1 | 89 / 40 s | 26000 / 8849 | 0.02% / 0.00% | 1 / 3 | 0 / 0 |

## gemini es

Accuracy, from the reading cards: score +1.38 (readers' error rate 9.0%, which pulls it towards 0)
95% interval: -5.67 to +10.37
Cards (first half): 68 of 68 disagreements: compact right 37, full right 23, neither 4, unclear 4
Cards (rest): 80 of 135 disagreements: compact right 16, full right 41, neither 20, unclear 3
Fallbacks: 8 of 75 short calls: echo-mismatch 2, invalid-output 6
Wall time: full 1301 s, compact 579 s
Time without rate-limit waits, failed tries included: compact 42.2% of full
Output tokens: full 320237, compact 105824 (33.0%); calls that reported none: 0
Text loss (words of the passage the reply does not hold): full 0.04%, compact 0.00%
Lost speakers (named by one format in a passage, not by the other): by compact 21, by full 25
Failed arms: full 0 passages (tries: none), compact 0 passages (tries: none)

By tag:

| tag | passages | novels | | score | fallbacks | wall time full / compact | output tokens full / compact | text loss full / compact | lost speakers by compact / full | failed full / compact |
|---|---|---|---|---|---|---|---|---|---|---|
| dialogueMark: dash | 51 | 10 |  | +0.84 | 7 of 64: echo-mismatch 2, invalid-output 5 | 1118 / 481 s | 275775 / 89332 | 0.05% / 0.00% | 16 / 19 | 0 / 0 |
| dialogueMark: «» | 9 | 4 |  | +11.24 | 1 of 11: invalid-output 1 | 183 / 98 s | 44462 / 16492 | 0.03% / 0.00% | 5 / 6 | 0 / 0 |
| dialogueShare: between | 20 | 9 |  | -0.40 | 0 of 26: none | 512 / 185 s | 112641 / 32523 | 0.05% / 0.00% | 6 / 10 | 0 / 0 |
| dialogueShare: over 50% | 20 | 8 |  | +2.13 | 6 of 24: echo-mismatch 2, invalid-output 4 | 394 / 214 s | 108498 / 43977 | 0.05% / 0.00% | 4 / 1 | 0 / 0 |
| dialogueShare: under 20% | 20 | 9 |  | +2.42 | 2 of 25: invalid-output 2 | 394 / 180 s | 99098 / 29324 | 0.04% / 0.00% | 11 / 14 | 0 / 0 |
| year: 1605 | 6 | 1 | few books | +0.00 | 2 of 7: echo-mismatch 2 | 80 / 62 s | 22381 / 10657 | 0.10% / 0.00% | 2 / 0 | 0 / 0 |
| year: 1884 | 6 | 1 | few books | -0.39 | 1 of 7: invalid-output 1 | 171 / 55 s | 33092 / 11769 | 0.09% / 0.00% | 0 / 0 | 0 / 0 |
| year: 1889 | 6 | 1 | few books | +3.50 | 1 of 8: invalid-output 1 | 175 / 54 s | 45347 / 11539 | 0.04% / 0.00% | 1 / 2 | 0 / 0 |
| year: 1891 | 6 | 1 | few books | -13.42 | 1 of 7: invalid-output 1 | 100 / 47 s | 24401 / 8189 | 0.03% / 0.00% | 0 / 0 | 0 / 0 |
| year: 1898 | 6 | 1 | few books | +0.06 | 0 of 8: none | 105 / 55 s | 26204 / 9307 | 0.03% / 0.00% | 1 / 6 | 0 / 0 |
| year: 1906 | 6 | 1 | few books | -3.94 | 1 of 8: invalid-output 1 | 150 / 54 s | 42778 / 11834 | 0.05% / 0.00% | 3 / 3 | 0 / 0 |
| year: 1907 | 6 | 1 | few books | -8.64 | 1 of 8: invalid-output 1 | 157 / 96 s | 37267 / 18700 | 0.03% / 0.00% | 2 / 4 | 0 / 0 |
| year: 1908 | 6 | 1 | few books | +2.38 | 0 of 8: none | 135 / 51 s | 33163 / 5643 | 0.04% / 0.00% | 3 / 4 | 0 / 0 |
| year: 1914 | 6 | 1 | few books | +24.79 | 0 of 7: none | 109 / 41 s | 27155 / 6347 | 0.00% / 0.00% | 4 / 2 | 0 / 0 |
| year: 1918 | 6 | 1 | few books | +2.00 | 1 of 7: invalid-output 1 | 120 / 64 s | 28449 / 11839 | 0.03% / 0.02% | 5 / 4 | 0 / 0 |

By book:

| book | passages | novels | | score | fallbacks | wall time full / compact | output tokens full / compact | text loss full / compact | lost speakers by compact / full | failed full / compact |
|---|---|---|---|---|---|---|---|---|---|---|
| es-2000 | 6 | 1 |  | +0.00 | 2 of 7: echo-mismatch 2 | 80 / 62 s | 22381 / 10657 | 0.10% / 0.00% | 2 / 0 | 0 / 0 |
| es-23035 | 6 | 1 |  | -13.42 | 1 of 7: invalid-output 1 | 100 / 47 s | 24401 / 8189 | 0.03% / 0.00% | 0 / 0 | 0 / 0 |
| es-23236 | 6 | 1 |  | +2.00 | 1 of 7: invalid-output 1 | 120 / 64 s | 28449 / 11839 | 0.03% / 0.02% | 5 / 4 | 0 / 0 |
| es-25640 | 6 | 1 |  | +24.79 | 0 of 7: none | 109 / 41 s | 27155 / 6347 | 0.00% / 0.00% | 4 / 2 | 0 / 0 |
| es-25777 | 6 | 1 |  | -0.39 | 1 of 7: invalid-output 1 | 171 / 55 s | 33092 / 11769 | 0.09% / 0.00% | 0 / 0 | 0 / 0 |
| es-26655 | 6 | 1 |  | -3.94 | 1 of 8: invalid-output 1 | 150 / 54 s | 42778 / 11834 | 0.05% / 0.00% | 3 / 3 | 0 / 0 |
| es-26771 | 6 | 1 |  | -8.64 | 1 of 8: invalid-output 1 | 157 / 96 s | 37267 / 18700 | 0.03% / 0.00% | 2 / 4 | 0 / 0 |
| es-26983 | 6 | 1 |  | +2.38 | 0 of 8: none | 135 / 51 s | 33163 / 5643 | 0.04% / 0.00% | 3 / 4 | 0 / 0 |
| es-52597 | 6 | 1 |  | +3.50 | 1 of 8: invalid-output 1 | 175 / 54 s | 45347 / 11539 | 0.04% / 0.00% | 1 / 2 | 0 / 0 |
| es-55514 | 6 | 1 |  | +0.06 | 0 of 8: none | 105 / 55 s | 26204 / 9307 | 0.03% / 0.00% | 1 / 6 | 0 / 0 |

## gemini fr

Accuracy, from the reading cards: score -0.26 (readers' error rate 9.0%, which pulls it towards 0)
95% interval: -7.89 to +8.94
Cards (first half): 80 of 150 disagreements: compact right 31, full right 34, neither 14, unclear 1
Cards (rest): 80 of 177 disagreements: compact right 29, full right 43, neither 6, unclear 2
Fallbacks: 3 of 78 short calls: echo-mismatch 2, invalid-output 1
Wall time: full 1543 s, compact 657 s
Time without rate-limit waits, failed tries included: compact 40.3% of full
Output tokens: full 417087, compact 135360 (32.5%); calls that reported none: 0
Text loss (words of the passage the reply does not hold): full 0.08%, compact 0.00%
Lost speakers (named by one format in a passage, not by the other): by compact 18, by full 19
Failed arms: full 0 passages (tries: none), compact 0 passages (tries: none)

By tag:

| tag | passages | novels | | score | fallbacks | wall time full / compact | output tokens full / compact | text loss full / compact | lost speakers by compact / full | failed full / compact |
|---|---|---|---|---|---|---|---|---|---|---|
| dialogueMark: dash | 47 | 14 |  | +2.10 | 3 of 62: echo-mismatch 2, invalid-output 1 | 1327 / 592 s | 361070 / 123581 | 0.10% / 0.00% | 15 / 13 | 0 / 0 |
| dialogueMark: «» | 13 | 9 |  | -15.91 | 0 of 16: none | 215 / 66 s | 56017 / 11779 | 0.02% / 0.00% | 3 / 6 | 0 / 0 |
| dialogueShare: between | 20 | 12 |  | -5.66 | 1 of 25: echo-mismatch 1 | 624 / 194 s | 163977 / 42666 | 0.13% / 0.00% | 6 / 6 | 0 / 0 |
| dialogueShare: over 50% | 20 | 12 |  | +3.90 | 1 of 27: echo-mismatch 1 | 535 / 273 s | 145413 / 60604 | 0.08% / 0.00% | 10 / 7 | 0 / 0 |
| dialogueShare: under 20% | 20 | 13 |  | -9.88 | 1 of 26: invalid-output 1 | 384 / 191 s | 107697 / 32090 | 0.04% / 0.00% | 2 / 6 | 0 / 0 |
| year: 1844 | 8 | 2 | few books | +3.82 | 0 of 10: none | 195 / 56 s | 48916 / 10309 | 0.16% / 0.00% | 2 / 2 | 0 / 0 |
| year: 1848 | 5 | 1 | few books | -2.76 | 0 of 6: none | 125 / 24 s | 31094 / 5391 | 0.04% / 0.00% | 1 / 4 | 0 / 0 |
| year: 1864 | 5 | 1 | few books | +0.61 | 0 of 6: none | 225 / 68 s | 62531 / 12583 | 0.04% / 0.00% | 0 / 0 | 0 / 0 |
| year: 1865 | 4 | 1 | few books | -5.14 | 0 of 6: none | 77 / 58 s | 22790 / 16116 | 0.05% / 0.00% | 0 / 0 | 0 / 0 |
| year: 1869 | 4 | 1 | few books | -8.02 | 0 of 5: none | 74 / 66 s | 22181 / 14335 | 0.04% / 0.00% | 2 / 1 | 0 / 0 |
| year: 1870 | 5 | 1 | few books | +11.18 | 2 of 6: echo-mismatch 2 | 105 / 99 s | 28062 / 20225 | 0.08% / 0.00% | 2 / 1 | 0 / 0 |
| year: 1875 | 4 | 1 | few books | -3.33 | 0 of 6: none | 208 / 43 s | 60492 / 10345 | 0.02% / 0.00% | 0 / 0 | 0 / 0 |
| year: 1894 | 4 | 1 | few books | -12.21 | 0 of 5: none | 85 / 25 s | 20276 / 5568 | 0.07% / 0.00% | 0 / 1 | 0 / 0 |
| year: 1907 | 4 | 1 | few books | +4.33 | 0 of 5: none | 86 / 28 s | 23437 / 4275 | 0.07% / 0.00% | 4 / 2 | 0 / 0 |
| year: 1908 | 4 | 1 | few books | -11.28 | 1 of 5: invalid-output 1 | 86 / 43 s | 24802 / 9869 | 0.00% / 0.00% | 2 / 3 | 0 / 0 |
| year: 1910 | 4 | 1 | few books | -5.30 | 0 of 5: none | 86 / 55 s | 21462 / 3971 | 0.04% / 0.00% | 1 / 0 | 0 / 0 |
| year: 1913 | 5 | 1 | few books | +12.85 | 0 of 6: none | 82 / 23 s | 19484 / 5179 | 0.00% / 0.00% | 3 / 4 | 0 / 0 |
| year: 1925 | 4 | 1 | few books | -0.07 | 0 of 7: none | 111 / 69 s | 31560 / 17194 | 0.32% / 0.00% | 1 / 1 | 0 / 0 |

By book:

| book | passages | novels | | score | fallbacks | wall time full / compact | output tokens full / compact | text loss full / compact | lost speakers by compact / full | failed full / compact |
|---|---|---|---|---|---|---|---|---|---|---|
| fr-13951 | 4 | 1 |  | -11.02 | 0 of 5: none | 114 / 35 s | 29710 / 6409 | 0.09% / 0.00% | 1 / 1 | 0 / 0 |
| fr-14287 | 4 | 1 |  | -3.33 | 0 of 6: none | 208 / 43 s | 60492 / 10345 | 0.02% / 0.00% | 0 / 0 | 0 / 0 |
| fr-17989 | 4 | 1 |  | +23.66 | 0 of 5: none | 81 / 21 s | 19206 / 3900 | 0.24% / 0.00% | 1 / 1 | 0 / 0 |
| fr-19919 | 4 | 1 |  | -8.02 | 0 of 5: none | 74 / 66 s | 22181 / 14335 | 0.04% / 0.00% | 2 / 1 | 0 / 0 |
| fr-2419 | 5 | 1 |  | -2.76 | 0 of 6: none | 125 / 24 s | 31094 / 5391 | 0.04% / 0.00% | 1 / 4 | 0 / 0 |
| fr-24850 | 4 | 1 |  | -12.21 | 0 of 5: none | 85 / 25 s | 20276 / 5568 | 0.07% / 0.00% | 0 / 1 | 0 / 0 |
| fr-2650 | 5 | 1 |  | +12.85 | 0 of 6: none | 82 / 23 s | 19484 / 5179 | 0.00% / 0.00% | 3 / 4 | 0 / 0 |
| fr-32854 | 4 | 1 |  | +4.33 | 0 of 5: none | 86 / 28 s | 23437 / 4275 | 0.07% / 0.00% | 4 / 2 | 0 / 0 |
| fr-38674 | 4 | 1 |  | -5.14 | 0 of 6: none | 77 / 58 s | 22790 / 16116 | 0.05% / 0.00% | 0 / 0 | 0 / 0 |
| fr-4791 | 5 | 1 |  | +0.61 | 0 of 6: none | 225 / 68 s | 62531 / 12583 | 0.04% / 0.00% | 0 / 0 | 0 / 0 |
| fr-5097 | 5 | 1 |  | +11.18 | 2 of 6: echo-mismatch 2 | 105 / 99 s | 28062 / 20225 | 0.08% / 0.00% | 2 / 1 | 0 / 0 |
| fr-62215 | 4 | 1 |  | -5.30 | 0 of 5: none | 86 / 55 s | 21462 / 3971 | 0.04% / 0.00% | 1 / 0 | 0 / 0 |
| fr-76724 | 4 | 1 |  | -11.28 | 1 of 5: invalid-output 1 | 86 / 43 s | 24802 / 9869 | 0.00% / 0.00% | 2 / 3 | 0 / 0 |
| fr-78101 | 4 | 1 |  | -0.07 | 0 of 7: none | 111 / 69 s | 31560 / 17194 | 0.32% / 0.00% | 1 / 1 | 0 / 0 |

## gemini ja

Settled at halfway: the figures are those of the first half.
Accuracy: the cards are not read yet
95% interval: —
Fallbacks: 14 of 38 short calls: echo-mismatch 6, invalid-output 7, unknown-speaker 1
Wall time: full 1016 s, compact 1163 s
Time without rate-limit waits, failed tries included: compact 113.7% of full
Output tokens: full 290515, compact 325370 (112.0%); calls that reported none: 0
Text loss (words of the passage the reply does not hold): full 0.72%, compact 0.06%
Lost speakers (named by one format in a passage, not by the other): by compact 8, by full 14
Failed arms: full 0 passages (tries: none), compact 0 passages (tries: none)

By tag:

| tag | passages | novels | | score | fallbacks | wall time full / compact | output tokens full / compact | text loss full / compact | lost speakers by compact / full | failed full / compact |
|---|---|---|---|---|---|---|---|---|---|---|
| dialogueMark: 「」 | 27 | 11 |  | — | 13 of 35: echo-mismatch 6, invalid-output 6, unknown-speaker 1 | 956 / 1081 s | 271205 / 301157 | 0.74% / 0.05% | 8 / 14 | 0 / 0 |
| dialogueMark: 『』 | 3 | 2 | few books | — | 1 of 3: invalid-output 1 | 61 / 82 s | 19310 / 24213 | 0.27% / 0.22% | 0 / 0 | 0 / 0 |
| dialogueShare: between | 11 | 7 |  | — | 5 of 14: echo-mismatch 4, invalid-output 1 | 440 / 421 s | 129747 / 123192 | 1.67% / 0.05% | 2 / 4 | 0 / 0 |
| dialogueShare: over 50% | 10 | 6 |  | — | 5 of 12: invalid-output 4, unknown-speaker 1 | 276 / 285 s | 74910 / 88027 | 0.12% / 0.08% | 4 / 7 | 0 / 0 |
| dialogueShare: under 20% | 9 | 6 |  | — | 4 of 12: echo-mismatch 2, invalid-output 2 | 301 / 456 s | 85858 / 114151 | 0.10% / 0.05% | 2 / 3 | 0 / 0 |
| year: 1908 | 8 | 3 | few books | — | 5 of 10: echo-mismatch 3, invalid-output 1, unknown-speaker 1 | 283 / 367 s | 85124 / 106247 | 2.28% / 0.09% | 5 / 9 | 0 / 0 |
| year: 1910 | 1 | 1 | few books | — | 0 of 1: none | 18 / 6 s | 5705 / 1767 | 0.12% / 0.00% | 0 / 0 | 0 / 0 |
| year: 1911 | 2 | 1 | few books | — | 1 of 2: invalid-output 1 | 43 / 75 s | 13605 / 22446 | 0.35% / 0.33% | 0 / 0 | 0 / 0 |
| year: 1912 | 2 | 1 | few books | — | 0 of 2: none | 42 / 6 s | 8472 / 1363 | 0.13% / 0.00% | 0 / 0 | 0 / 0 |
| year: 1919 | 2 | 1 | few books | — | 0 of 2: none | 25 / 18 s | 8128 / 5565 | 0.00% / 0.00% | 2 / 1 | 0 / 0 |
| year: 2010 | 4 | 2 | few books | — | 1 of 4: invalid-output 1 | 65 / 65 s | 19603 / 20300 | 0.00% / 0.00% | 0 / 1 | 0 / 0 |
| year: 2011 | 6 | 2 | few books | — | 1 of 8: echo-mismatch 1 | 276 / 123 s | 79182 / 34089 | 0.14% / 0.01% | 1 / 2 | 0 / 0 |
| year: 2012 | 5 | 2 | few books | — | 6 of 9: echo-mismatch 2, invalid-output 4 | 265 / 502 s | 70696 / 133593 | 0.14% / 0.07% | 0 / 1 | 0 / 0 |

By book:

| book | passages | novels | | score | fallbacks | wall time full / compact | output tokens full / compact | text loss full / compact | lost speakers by compact / full | failed full / compact |
|---|---|---|---|---|---|---|---|---|---|---|
| ja-31757 | 2 | 1 |  | — | 1 of 2: invalid-output 1 | 43 / 75 s | 13605 / 22446 | 0.35% / 0.33% | 0 / 0 | 0 / 0 |
| ja-32941 | 3 | 1 |  | — | 2 of 3: echo-mismatch 1, unknown-speaker 1 | 66 / 48 s | 18465 / 14345 | 0.14% / 0.12% | 3 / 5 | 0 / 0 |
| ja-32978 | 2 | 1 |  | — | 0 of 2: none | 33 / 15 s | 10906 / 4518 | 0.00% / 0.00% | 0 / 0 | 0 / 0 |
| ja-33307 | 2 | 1 |  | — | 0 of 2: none | 25 / 18 s | 8128 / 5565 | 0.00% / 0.00% | 2 / 1 | 0 / 0 |
| ja-34013 | 2 | 1 |  | — | 1 of 3: invalid-output 1 | 127 / 233 s | 37543 / 67565 | 5.95% / 0.12% | 0 / 2 | 0 / 0 |
| ja-34084 | 1 | 1 |  | — | 0 of 1: none | 18 / 6 s | 5705 / 1767 | 0.12% / 0.00% | 0 / 0 | 0 / 0 |
| ja-34158 | 2 | 1 |  | — | 1 of 2: invalid-output 1 | 32 / 50 s | 8697 / 15782 | 0.00% / 0.00% | 0 / 1 | 0 / 0 |
| ja-35018 | 3 | 1 |  | — | 0 of 4: none | 96 / 36 s | 30345 / 9887 | 0.04% / 0.00% | 1 / 2 | 0 / 0 |
| ja-35327 | 3 | 1 |  | — | 2 of 4: echo-mismatch 2 | 89 / 86 s | 29116 / 24337 | 0.21% / 0.06% | 2 / 2 | 0 / 0 |
| ja-36358 | 3 | 1 |  | — | 1 of 4: echo-mismatch 1 | 180 / 87 s | 48837 / 24202 | 0.24% / 0.01% | 0 / 0 | 0 / 0 |
| ja-36459 | 2 | 1 |  | — | 0 of 2: none | 42 / 6 s | 8472 / 1363 | 0.13% / 0.00% | 0 / 0 | 0 / 0 |
| ja-39287 | 2 | 1 |  | — | 3 of 4: echo-mismatch 2, invalid-output 1 | 127 / 317 s | 30403 / 76158 | 0.09% / 0.03% | 0 / 0 | 0 / 0 |
| ja-41325 | 3 | 1 |  | — | 3 of 5: invalid-output 3 | 138 / 185 s | 40293 / 57435 | 0.16% / 0.10% | 0 / 1 | 0 / 0 |

## gemini zh

Accuracy, from the reading cards: score -5.19 (readers' error rate 9.0%, which pulls it towards 0)
95% interval: -17.21 to +4.49
Cards (first half): 80 of 341 disagreements: compact right 22, full right 29, neither 29, unclear 0
Cards (rest): 80 of 458 disagreements: compact right 24, full right 33, neither 23, unclear 0
Fallbacks: 27 of 73 short calls: echo-mismatch 14, invalid-output 8, shifted 1, unknown-speaker 4
Wall time: full 4047 s, compact 2633 s
Time without rate-limit waits, failed tries included: compact 65.2% of full
Output tokens: full 1194784, compact 747826 (62.6%); calls that reported none: 0
Text loss (words of the passage the reply does not hold): full 0.33%, compact 0.68%
Lost speakers (named by one format in a passage, not by the other): by compact 55, by full 84
Failed arms: full 0 passages (tries: none), compact 0 passages (tries: none)

By tag:

| tag | passages | novels | | score | fallbacks | wall time full / compact | output tokens full / compact | text loss full / compact | lost speakers by compact / full | failed full / compact |
|---|---|---|---|---|---|---|---|---|---|---|
| dialogueMark: "" | 4 | 1 | few books | -4.31 | 0 of 5: none | 187 / 33 s | 56222 / 8658 | 0.04% / 0.00% | 3 / 7 | 0 / 0 |
| dialogueMark: “” | 10 | 2 | few books | -6.39 | 7 of 14: echo-mismatch 4, invalid-output 2, shifted 1 | 831 / 737 s | 234720 / 209388 | 0.07% / 2.90% | 9 / 8 | 0 / 0 |
| dialogueMark: 「」 | 45 | 9 |  | -4.98 | 20 of 54: echo-mismatch 10, invalid-output 6, unknown-speaker 4 | 3029 / 1864 s | 903842 / 529780 | 0.45% / 0.05% | 43 / 69 | 0 / 0 |
| dialogueShare: between | 19 | 11 |  | +0.88 | 8 of 25: echo-mismatch 4, invalid-output 1, shifted 1, unknown-speaker 2 | 1634 / 897 s | 481914 / 260226 | 0.12% / 1.76% | 22 / 38 | 0 / 0 |
| dialogueShare: over 50% | 20 | 9 |  | -9.78 | 9 of 24: echo-mismatch 4, invalid-output 3, unknown-speaker 2 | 1191 / 717 s | 357859 / 205903 | 0.89% / 0.07% | 22 / 20 | 0 / 0 |
| dialogueShare: under 20% | 20 | 8 |  | -5.76 | 10 of 24: echo-mismatch 6, invalid-output 4 | 1222 / 1020 s | 355011 / 281697 | 0.04% / 0.05% | 11 / 26 | 0 / 0 |
| year: 1522 | 5 | 1 | few books | +11.27 | 1 of 6: echo-mismatch 1 | 458 / 114 s | 137598 / 31214 | 3.01% / 0.00% | 8 / 24 | 0 / 0 |
| year: 1589 | 5 | 1 | few books | +3.95 | 2 of 6: echo-mismatch 1, unknown-speaker 1 | 307 / 197 s | 90395 / 55694 | 0.04% / 0.27% | 5 / 6 | 0 / 0 |
| year: 1592 | 5 | 1 | few books | -1.46 | 3 of 7: echo-mismatch 2, unknown-speaker 1 | 593 / 387 s | 177745 / 112909 | 0.23% / 0.01% | 3 / 1 | 0 / 0 |
| year: 1605 | 5 | 1 | few books | +1.89 | 4 of 5: echo-mismatch 2, invalid-output 1, unknown-speaker 1 | 247 / 272 s | 74032 / 79873 | 0.04% / 0.00% | 1 / 1 | 0 / 0 |
| year: 1606 | 5 | 1 | few books | -6.96 | 1 of 6: echo-mismatch 1 | 299 / 190 s | 91170 / 52449 | 0.02% / 0.01% | 5 / 12 | 0 / 0 |
| year: 1623 | 5 | 1 | few books | +6.32 | 0 of 6: none | 258 / 52 s | 74976 / 12625 | 0.72% / 0.00% | 2 / 6 | 0 / 0 |
| year: 1695 | 4 | 1 | few books | -4.31 | 0 of 5: none | 187 / 33 s | 56222 / 8658 | 0.04% / 0.00% | 3 / 7 | 0 / 0 |
| year: 1750 | 5 | 1 | few books | -8.28 | 3 of 7: echo-mismatch 1, invalid-output 1, shifted 1 | 459 / 367 s | 130880 / 106820 | 0.09% / 5.77% | 7 / 7 | 0 / 0 |
| year: 1888 | 5 | 1 | few books | -8.75 | 2 of 6: invalid-output 1, unknown-speaker 1 | 507 / 330 s | 155074 / 99730 | 0.05% / 0.08% | 4 / 11 | 0 / 0 |
| year: 1905 | 5 | 1 | few books | +0.00 | 1 of 5: invalid-output 1 | 112 / 62 s | 31055 / 13595 | 0.03% / 0.05% | 2 / 3 | 0 / 0 |
| year: 1907 | 5 | 1 | few books | -35.34 | 6 of 7: echo-mismatch 3, invalid-output 3 | 249 / 260 s | 71797 / 71691 | 0.02% / 0.01% | 13 / 5 | 0 / 0 |
| year: 1912 | 5 | 1 | few books | -1.78 | 4 of 7: echo-mismatch 3, invalid-output 1 | 372 / 370 s | 103840 / 102568 | 0.05% / 0.04% | 2 / 1 | 0 / 0 |

By book:

| book | passages | novels | | score | fallbacks | wall time full / compact | output tokens full / compact | text loss full / compact | lost speakers by compact / full | failed full / compact |
|---|---|---|---|---|---|---|---|---|---|---|
| zh-23835 | 4 | 1 |  | -4.31 | 0 of 5: none | 187 / 33 s | 56222 / 8658 | 0.04% / 0.00% | 3 / 7 | 0 / 0 |
| zh-23838 | 5 | 1 |  | -6.96 | 1 of 6: echo-mismatch 1 | 299 / 190 s | 91170 / 52449 | 0.02% / 0.01% | 5 / 12 | 0 / 0 |
| zh-23863 | 5 | 1 |  | +3.95 | 2 of 6: echo-mismatch 1, unknown-speaker 1 | 307 / 197 s | 90395 / 55694 | 0.04% / 0.27% | 5 / 6 | 0 / 0 |
| zh-23910 | 5 | 1 |  | +1.89 | 4 of 5: echo-mismatch 2, invalid-output 1, unknown-speaker 1 | 247 / 272 s | 74032 / 79873 | 0.04% / 0.00% | 1 / 1 | 0 / 0 |
| zh-23950 | 5 | 1 |  | +11.27 | 1 of 6: echo-mismatch 1 | 458 / 114 s | 137598 / 31214 | 3.01% / 0.00% | 8 / 24 | 0 / 0 |
| zh-23962 | 5 | 1 |  | -1.46 | 3 of 7: echo-mismatch 2, unknown-speaker 1 | 593 / 387 s | 177745 / 112909 | 0.23% / 0.01% | 3 / 1 | 0 / 0 |
| zh-24029 | 5 | 1 |  | -35.34 | 6 of 7: echo-mismatch 3, invalid-output 3 | 249 / 260 s | 71797 / 71691 | 0.02% / 0.01% | 13 / 5 | 0 / 0 |
| zh-24032 | 5 | 1 |  | -8.28 | 3 of 7: echo-mismatch 1, invalid-output 1, shifted 1 | 459 / 367 s | 130880 / 106820 | 0.09% / 5.77% | 7 / 7 | 0 / 0 |
| zh-24231 | 5 | 1 |  | +6.32 | 0 of 6: none | 258 / 52 s | 74976 / 12625 | 0.72% / 0.00% | 2 / 6 | 0 / 0 |
| zh-25128 | 5 | 1 |  | +0.00 | 1 of 5: invalid-output 1 | 112 / 62 s | 31055 / 13595 | 0.03% / 0.05% | 2 / 3 | 0 / 0 |
| zh-25187 | 5 | 1 |  | -8.75 | 2 of 6: invalid-output 1, unknown-speaker 1 | 507 / 330 s | 155074 / 99730 | 0.05% / 0.08% | 4 / 11 | 0 / 0 |
| zh-25521 | 5 | 1 |  | -1.78 | 4 of 7: echo-mismatch 3, invalid-output 1 | 372 / 370 s | 103840 / 102568 | 0.05% / 0.04% | 2 / 1 | 0 / 0 |

## The rule on simulated data

| sample | compact worse by | swap rate | on | off | undecided |
|---|---|---|---|---|---|
| English | 0 | 0 | 100% | 0% | 0% |
| English | 0 | 1 in 60 | 99% | 1% | 0% |
| English | 0 | 1 in 30 | 98% | 2% | 0% |
| English | 0 | 1 in 15 | 97% | 4% | 0% |
| English | 1 | 0 | 73% | 27% | 0% |
| English | 1 | 1 in 60 | 79% | 21% | 0% |
| English | 1 | 1 in 30 | 80% | 20% | 0% |
| English | 1 | 1 in 15 | 79% | 21% | 0% |
| English | 2 | 0 | 15% | 85% | 0% |
| English | 2 | 1 in 60 | 42% | 58% | 0% |
| English | 2 | 1 in 30 | 46% | 54% | 0% |
| English | 2 | 1 in 15 | 51% | 49% | 0% |
| Other language | 0 | 0 | 100% | 0% | 0% |
| Other language | 0 | 1 in 60 | 98% | 2% | 0% |
| Other language | 0 | 1 in 30 | 96% | 5% | 0% |
| Other language | 0 | 1 in 15 | 90% | 11% | 0% |
| Other language | 1 | 0 | 87% | 13% | 0% |
| Other language | 1 | 1 in 60 | 80% | 20% | 0% |
| Other language | 1 | 1 in 30 | 76% | 24% | 0% |
| Other language | 1 | 1 in 15 | 72% | 28% | 0% |
| Other language | 2 | 0 | 51% | 49% | 0% |
| Other language | 2 | 1 in 60 | 51% | 49% | 0% |
| Other language | 2 | 1 in 30 | 51% | 50% | 0% |
| Other language | 2 | 1 in 15 | 52% | 48% | 0% |

## Limits

- Not tested: Russian, Dutch, Italian, Portuguese, Finnish and OpenAI-compatible endpoints.
- The Chinese texts are Ming, Qing and early vernacular, the Japanese about 1910 to 1940: a pass covers those, not modern books.
- The PDNC novels are famous, and a model may know who says a line. Playing with Fire, Coalfall and the contemporary group are shown on their own for this reason; contemporary English is not part of the English rule.
- The library books are mostly genre series; their publication decade and genre tags are given by hand.
- PDNC labels quotations only. Narration wrongly given to a character is not scored.
- The readers are models, tested in English and German only.
- The result holds for the models measured.
- Chapters with line breaks inside their paragraphs always use full text, whatever this test decides.
