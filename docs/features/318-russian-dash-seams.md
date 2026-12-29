---
status: active
shipped: null
owner: null
---

# 318: Russian dash lines are cut where speech and narration meet (#6593)

> Status: active. The parser part is built and measured. Still to come: the short-format comparison for Russian.
> Issue: [#6593](https://github.com/dudarenok-maker/Castwright/issues/6593). Follow-up of plans [298](298-stage2-compact-output.md) and [308](308-stage2-format-matrix.md). Engine: plan [247](247-dialogue-structure-attribution.md).
> Key files, all under `server/src/`: `analyzer/dialogue-structure/ru-dash-seams.ts` (new), `parser.ts`, `paragraph-recovery.ts` and `legibility.ts` in the same folder, `parsers/audio-tags.ts`, `analyzer/stage2-coverage.ts`
> URL surface: none (book analysis)
> OpenAPI ops: none

## Benefit / Rationale

A Russian line of dialogue puts speech and narration in one paragraph, with only dashes between them: `— Идём, — сказала она и открыла дверь. — Уже поздно.` The old rule missed more than half of the places where one ends and the other begins.

- **User:** narration between a character's lines goes to the narrator, not to the character. A book analysed earlier needs a new analysis.
- **Technical:** speech and narration spans for Russian are good enough to test the short stage-2 format on.
- **Architectural:** Russian has its own rules in one file. The other languages keep the shared path.

## The rules

`ruDialoguePieces` walks through a dash line and decides at each dash whether the text switches.

1. Only a dash behind `, ; : . ! ? …` can switch (closing quotes may stand between). A dash behind a bare word never does.
2. In speech, a lower-case piece is narration when a finite verb stands within 9 words. It stays speech when a clause opener (`а`, `но`, `что`, `если` and others) comes before the verb, or its first sentence has a second-person word. Behind `!` and `?`, only a clause opener as the first word counts.
3. Behind a comma there is more doubt. A relative clause that still awaits its predicate stays speech. So does a piece with a neuter verb, or with a pronoun subject before the verb, unless a comma and dash close it.
4. A capitalised piece is narration when it has a past-tense verb and no second-person word, and does not end in `?` or `!`.
5. A piece that ends in a colon and dash, with a past-tense verb or a verb of saying, is narration that introduces speech.
6. In narration, a dash behind a sentence end or a colon goes back to speech. Behind a comma it does so only if the narration opened inside a sentence.
7. When two or more dashes behind a sentence end stay undecided in one line, several turns have run together. Capitalised pieces behind a full stop are then not cut.

**Who speaks:**

8. A listed verb of saying names the speaker, as before. A verb directly followed by a cast name in the nominative names the speaker weakly, and only in a line with no listed tag. Every other narration piece names nobody.
9. The speech of one line is one turn, unless its listed tags point at different people.

**Around it:**

10. A voice cue that the importer put in front of the dash (`[emphatic] – Привет`) no longer hides the line. This also covers Spanish and French.
11. A Russian turn inside a paragraph is recovered when its speech ends in `!`, `?`, `…`, `?..` or `!..`, not only in a comma: `Дверь скрипнула. — Снег! — сказала Вера.` It still needs a tag that names a cast member or the first-person narrator.

## Measurements

Present-day Russian fiction from several authors. The books and the labels are not in the repository. A **seam** is a place where speech and narration meet. A **wrong cut** is a cut where there is no seam.

The rules were written on 10 books. The other books were set aside before that and scored once the rules were done.

| | Tuning books, before | Tuning books, now | Set-aside books, before | Set-aside books, now |
|---|---|---|---|---|
| Seams found | 186 of 380 (48.9%) | 364 of 380 (95.8%) | 181 of 446 (40.6%) | 431 of 446 (96.6%) |
| Wrong cuts | 0 | 0 | 0 | 8 |
| Words on the wrong side | 17.6% | 1.9% | 16.8% | 1.9% |

Seven of the 8 wrong cuts are in one paragraph, where a character retells a dialogue.

A second check on the set-aside books: 336 cuts that the old rule did not make, drawn at random (24 per book) from paragraphs outside the scored sample, were read by readers who were not told what the parser had decided. 3 were wrong. In two, narration that went on behind a comma and dash was taken for speech; in one, a quoted thought was given to the narrator.

| Tuning book | Seams before | Seams now | Words on the wrong side, before | Now |
|---|---|---|---|---|
| 22 | 29 of 39 | 38 of 39 | 8% | 4% |
| 85 | 20 of 32 | 32 of 32 | 5% | 0% |
| 97 | 10 of 45 | 38 of 45 | 31% | 11% |
| 138 | 19 of 49 | 45 of 49 | 24% | 2% |
| 174 | 22 of 33 | 32 of 33 | 9% | 1% |
| 184 | 22 of 38 | 37 of 38 | 8% | 1% |
| 283 | 18 of 42 | 42 of 42 | 19% | 0% |
| 366 | 11 of 36 | 36 of 36 | 27% | 0% |
| 440 | 19 of 39 | 39 of 39 | 29% | 0% |
| 555 | 16 of 27 | 25 of 27 | 8% | 1% |

**Rule 11** was added after the set-aside books were first scored. Both scores were run again on the final code and did not change; they use no cast, so they do not test this rule. Over the whole text of the 10 tuning books, with a stand-in cast taken from their tags, it recovers 153 more turns. All 153 are in book 22, which has many turns run together. About 45 of them were read, and all were real turns.

## Invariants to preserve

- `parseDialogueSpans` (`parser.ts`) leaves for `parseRuDialogueSpans` only when the language is `ru`. Output for every other language is unchanged, except rule 10 for Spanish and French.
- `splitEvidencedInteriorTurns` (`paragraph-recovery.ts`) keeps the length of the text, so no offset moves. Rule 11 applies to `ru` only.
- A cast member the model named is not replaced by a newly cut piece.
- `AUDIO_TAG_RUN` (`parsers/audio-tags.ts`) is the one pattern for voice cues beside a dash. The mock import in `src/lib/api.ts` builds its own copy of the merged-paragraph test from `AUDIO_TAGS` and must match `TURN_IN_PARAGRAPH` in `legibility.ts`.
- No text from the measured books goes into the repository.

## Known limits

- A narration piece without a finite verb is read as speech, and the pieces after it can then go wrong too.
- A `чтобы` or `не` clause before the verb, behind a comma, stays speech.
- A piece with a pronoun subject behind a comma stays speech when no comma and dash close it.
- Narration that introduces speech with a colon and dash is not read when the paragraph does not open with a dash.
- A character who retells a dialogue inside a line can be cut wrongly.
- A female name that does not decline and ends in a consonant (`Элис`), as the object of a masculine verb, can be taken for the speaker, but only weakly.
- Narration that goes on behind a comma and dash after other narration can be read as speech, and a quoted thought around a tag as narration.
- Where a book has many turns run together in one paragraph, the parser holds back.
- By the code, rule 11's gap also exists in Spanish and French ([#6804](https://github.com/dudarenok-maker/Castwright/issues/6804)).

## Test plan

### Automated coverage

- `server/src/analyzer/dialogue-structure/ru-dash-seams.test.ts`: where narration starts, where speech resumes, what stays speech, who speaks, turn-taking.
- `server/src/analyzer/dialogue-structure/tagged-dash-lines.test.ts`: voice cues beside the dash in ru, es and fr, for every reader of such a line.
- `server/src/analyzer/dialogue-structure/paragraph-recovery.test.ts`: turns ending in `!`, `?`, `…` and `?..`, and lines that must stay whole.
- `server/src/analyzer/dialogue-structure/parser.test.ts`: the older Russian cases. Two of them changed their expected spans.
- `src/lib/api.mock-import-notice.test.ts`: the mock import counts turns beside a voice cue.

All test sentences are invented.

### Manual acceptance walkthrough

1. Analyse a Russian book with dash dialogue again.
2. On the Manuscript page, look at lines such as `— …, — сказал он и сел. — …` → the middle part is on the narrator, and both outer parts are on the same character.

## Out of scope

**Still to come:** Russian is not in `UNIT_LANGUAGES`, so its analysis keeps the full stage-2 format. The short format is to be compared with it on Russian passages by blind reading, with the tooling and the rule of plan 308. That comparison decides, in a separate PR.

## Ship notes

(Filled in when the status becomes `stable`.)
