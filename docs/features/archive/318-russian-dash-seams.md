---
status: stable
shipped: 2026-12-31
owner: null
---

# 318: Russian dash lines are cut where speech and narration meet (#6593)

> Status: stable, shipped 2026-12-31 (see "Ship notes"). The parser part is built and measured, and the short-format comparison is done (2026-12-30: on for the local model, plan [308](308-stage2-format-matrix.md#russian-on-the-local-model-2026-12-30-6593)). A real Russian book was analysed on 2026-12-30 (on-box row B115, since removed from the register; see "Real-book acceptance").
> Issue: [#6593](https://github.com/dudarenok-maker/Castwright/issues/6593). Follow-up of plans [298](298-stage2-compact-output.md) and [308](308-stage2-format-matrix.md). Engine: plan [247](../247-dialogue-structure-attribution.md).
> Key files, all under `server/src/`: `analyzer/dialogue-structure/ru-dash-seams.ts` (new), `parser.ts`, `paragraph-recovery.ts` and `legibility.ts` in the same folder, `parsers/audio-tags.ts`, `analyzer/stage2-coverage.ts`. For full replies: `analyzer/dialogue-structure/split-lumped.ts` (new), `runStructureEngine` and `recoverNarratorLines` in `routes/analysis.ts`, `analyzer/recover-tagged-lines.ts`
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
   - **A verb of saying with its subject right behind it is the tag**, wherever it stands in the first sentence and whatever stands around it: `— Течёт? — спросил Егор, но лесник отмахнулся: не до тебя, мол.`, `— Идём, — даже не обернувшись, сказала Вера.` The subject is a pronoun or a capitalised word in the nominative. The verb does not count when a clause opener or another subject stands directly before it (`— Поздно, — как сказал Игнат, — и темно.`), or when it belongs to a relative or conjunction clause (`— Лодка, — о которой говорил он, — утонула.`).
   - Phrases such as `как всегда`, `как можно тише`, `что было сил`, `в который раз`, `даже не обернувшись,` open a tag, not a clause of the speech, when the author's verb follows. So does `тот`, `та` or `те` with a verb of saying or a listed action behind `!`, `?` or `…` (`— Готов? — тот кивнул.`).
   - A piece that begins again with the words broken off before the dash stays speech: `— Он… — он утонул.`
3. Behind a comma there is more doubt. A relative clause that still awaits its predicate stays speech. So does a piece with a neuter verb, or with a pronoun subject before the verb, unless a comma and dash close it.
4. A capitalised piece is narration when it has a past-tense verb and no second-person word, and does not end in `?` or `!`.
5. A piece that ends in a colon and dash, with a past-tense verb or a verb of saying, is narration that introduces speech.
6. In narration, a dash behind a sentence end or a colon goes back to speech. Behind a comma it does so only if the narration opened inside a sentence.
7. A lower-case piece that is one sentence and ends in `?` or `!` stays speech (`— Как? — уже ушли?`), unless it holds a listed verb of saying or a colon.
8. Speech that pauses at a dash can look like narration: `— Я… — забыла, — сказала Элли.` When the next piece opens in lower case with a verb of saying, the piece before it was speech after all, and the line's tag stays a tag. This holds when
   - the piece before it is a single word, or
   - a cast name stands behind the verb, at most one word further (`сказала тётя Вера`), or a pronoun does and the piece before it names no cast member as its subject.

   A piece that has a verb of saying itself, from either of the parser's two lists, gives way only when it is a single word, or to a cast name when it has no pronoun or name of its own. Otherwise the dash goes back to speech, as in `— Вчера, — сказал Игнат, — говорила Вера другое.`
9. When two or more dashes behind a sentence end stay undecided in one line, several turns have run together. Capitalised pieces behind a full stop are then not cut.

**Who speaks:**

10. A listed verb of saying names the speaker, as before. A verb directly followed by a cast name in the nominative names the speaker weakly, and only in a line with no listed tag. Every other narration piece names nobody.
11. The speech of one line is one turn, unless its listed tags point at different people.

**Around it:**

12. A voice cue that the importer put beside a dash no longer hides anything.
    - In front of the dash that opens the line (`[emphatic] – Привет`): every reader of such a line accepts it, in Russian, Spanish and French.
    - Behind that dash: the coverage check (`classifyDialogueLine`) and the count of merged turns (`TURN_IN_PARAGRAPH`) accept it too.
    - Beside a dash inside a Russian line, on either side (`— Стой! [emphatic] — сказала Вера.`): the line is cut as if the cue were not there. The analysis itself takes the cues out before it reads the lines, so this matters only to code that calls the parser directly.
13. A Russian turn inside a paragraph is recovered when its speech ends in `!`, `?`, `…`, `?..` or `!..`, not only in a comma: `Дверь скрипнула. — Снег! — сказала Вера.` It still needs a tag that names a cast member or the first-person narrator.

## Full replies: a line returned in one sentence (#6841)

In the full stage-2 format the model often returns `— Идём, — сказала Вера.` as one sentence of Вера, so the tag is read in her voice. The full format is used on Gemini and OpenAI-compatible endpoints, and to redo a rejected short reply. The owner decided on 2026-12-30: the server splits such a sentence and gives the narration to the narrator. `splitLumpedDashLines` does this between `alignSentences` and `crossExamine`.

**What is cut.** Only a Russian sentence that spans speech and narration, stands in one dash line, and whose text is exactly the chapter's. The chapter must be at or above the 80% alignment floor and have no line breaks inside its paragraphs. Everything else stays whole and marked for review, as before.

**What was never lumped.** A sentence that holds only a dash or a mark of the span beside it, and no letter or digit of it (`— Идём, —` with `сказала Вера.` behind it), counted as speech and narration in one. Under the same conditions, in a dash line or a paragraph that opens with quoted speech, it is now decided as speech or narration alone: it is not marked for that dash, and speech that the model gave to the narrator is filled from its tag. In a paragraph that opens with narration it stays marked: the quotation marks can hold a sign (`На двери висела табличка. «Закрыто». Вера ответила не сразу.`).

**How.**

- The cuts are those of the short format (`paragraphUnits` in `stage2-units.ts`). The text is the model's own, cut and never rewritten. A piece without a letter or digit goes with its neighbour. A voice cue between two pieces stays with the speech.
- Narration goes to the narrator, with its dash. Speech keeps the model's speaker and is then checked against its tag as usual, also when the model gave the whole line to the narrator.
- `emotion`, `instruct` and `vocalization` stay on the speech. A scene break stays on the first piece. The chapter's sentences are numbered anew.

**The step after it keeps the narration too.** When all chapters are done, `recoverTaggedNarratorLines` gives lines that were left on the narrator to a speaker named beside them. It took every narrator sentence with a dash in front for speech, so in `— Что там? — Вера прищурилась.` before `Игнат ответил не сразу.` the piece `— Вера прищурилась.` went to Игнат. Both jobs now call it through `recoverNarratorLines`: in Russian, a sentence that the parser reads as narration inside a dash line is not taken, whether the server cut it off or the model returned it alone. The chapter's structure is read again for this and nothing is stored, so a chapter resumed from the cache comes out as in a fresh run. A sentence is known for narration in two ways:

1. **By its words.** The chapter has them, and only as narration inside dash lines. This needs no place in the chapter, so it also holds under the 80% floor. Without it one long piece that the chapter repeats (`— сказала Вера, улыбаясь.`) could be placed on the wrong copy when the cut chapter was read again, which put the chapter under the floor and lost all its narration.
2. **By its place.** The chapter has the words as speech too, and the sentence stands on the narration. This needs a chapter at or above the floor.

**Where the step still works as before #6841:**

- with the engine off, and in a chapter with line breaks inside its paragraphs;
- under the floor, for words that the chapter has as speech too;
- when the sentence is not exactly the chapter's text. If the chapter has `— Вера прищурилась и подняла свой фонарь.` and the model returned it without `свой`, the sentence still goes to the speaker named beside it;
- outside dash lines.

**And it takes a line beside a tag only in the tag's own paragraph (#6888, #6898; Russian, Spanish, French and German).** The step takes the sentence before a tag, and the sentence after it for speech that the tag interrupts (`— Идём, — сказала Вера. — Скорее!`). It took the first line of the next paragraph and the last line of the one before too, which can be another speaker's turn. `recoverNarratorLines` now reads from the chapter text where each sentence stands. A blank line between the two ends the paragraph, and so does a single line break, unless the chapter's lines break inside its paragraphs: there only a blank line ends one. Where a sentence's place is not found, the sentence is taken as before. A tag that ends in a colon introduces the line in the next paragraph (`Вера сказала:` / `— Пойдём домой.`), so that line is taken too. Closing marks, spaces and voice cues may stand behind the colon. A colon in the middle of the sentence does not count, and neither does one behind a second tag that does not name the same person (`Когда Вера спросила об этом, Антон ответил:`): the line then stays on the narrator. A line behind a colon is also not taken when the sentence after it holds a tag in the same paragraph; a tag in a later paragraph says nothing about the line. Some books print a line and its “he said” in two paragraphs: such a line stays on the narrator. This holds with the engine off and nothing is stored. A long tag that the chapter repeats can be placed on its first copy, which would put paragraphs between it and the speech on its own line, so no paragraph ends where the next sentence's own paragraph holds the tag in front of it. English is unchanged: its tags take only the sentence before.

**A dialogue that a character retells stays whole**, from the first retold piece to the end of the line. A real tag in front of it is still cut. A narration piece is taken for retold when one of these is true:

1. A quotation runs over it (`— «Уходи, — сказал старик, — и не возвращайся».`).
2. The speech before it is one quotation, or ends in one behind a colon (`— А он мне: «Уходи», — сказал старик.`).
3. It has a first-person word outside quotation marks, or is only a verb in `-ю`, in a book not told by an "I" (`— Уходи! — закричал я. — И он ушёл.`). A book counts as told by an "I" when at least 20% of the chapter's plain paragraphs have a first-person word. Measured: 36% or more in such books, up to 9% in the others.
4. It is only a verb in the present tense, with no subject (`— А он мне: уходи, — говорит.`).

**Measured on saved replies.** 60 passages from 14 private books, each answered in both formats by the local model, plus the two sections of the real-book run that were redone in full. The rules were written on 7 books and those two sections, and scored on the other 7. Rule 3's "outside quotation marks" came after that score, from an invented sentence; it added one right cut to the set-aside books and changed nothing else. "Real" means that the short reply has the piece on the narrator too. The figures cover the structure engine and the recovery of tagged lines after it. The second look at open lines asks a model and is not in them.

| | Tuning books | Set-aside books | Two real-book sections |
|---|---|---|---|
| Real narration pieces on the narrator, before | 190 of 348 (54.6%) | 246 of 371 (66.3%) | 3 of 28 |
| Now | 344 of 348 (98.9%) | 347 of 371 (93.5%) | 28 of 28 |
| Pieces cut away | 205 | 111 | 26 |
| Wrong cuts, by reading each one the short reply has on a character | 1 (0.5%) | 1 (0.9%) | 0 |
| Pieces the parser reads as speech, moved to the narrator | 2, better | 0 | not counted |
| Speech pieces with another speaker than before, those included | 2, better | 1, better | not counted |
| Dash-line sentences that counted as both | 223 | 203 | 30 |
| Of these only touching the span beside them, no longer marked as both | 19 | 68 | 0 |
| Left whole and marked | 0 | 26 | 4 |
| Sentences marked for review, with the cuts, before and after the rule for touching sentences | 1092, 1081 | 1007, 970 | 58, 58 |

- For the two sections "real" is by hand: 38 pieces, of which 9 are retold and 1 is a miscount. None of the 9 was cut. The on-box notes counted 2 on the narrator before, this count 3.
- Of the 24 real pieces still missing in the set-aside books, 20 are in one passage under the floor (75.9% aligned).
- The 26 left whole are all in that same passage. In the two sections, 4 sentences and the rest of a fifth hold the 10 pieces left.
- Of the sentences that only touch the span beside them, some are still marked for another reason, such as speech without a tag. The rule filled the speech of 1 sentence that the model gave to the narrator, with the speaker the short reply has too. No other speaker changed.
- The recovery step takes 1 sentence in the 60 passages, and the short reply agrees. Before #6888 it took 3 more, all in one passage and all the first line of a new paragraph: lines of a storyteller who speaks as "I", which the short reply has on the narrator. #6898 changes nothing in these passages.
- The saved Spanish replies (297, for 60 passages of 10 public-domain books) leave no line that the step takes. On the saved French replies (284, for 60 passages of 14 books) it takes 8 lines and on the German ones (232, for 60 passages of 15 books) 17. Before #6898 it took 14 French lines: the short reply has all 6 that now stay on the narrator there too. German is unchanged.
- As a test, every sentence of these replies was put on the narrator, and each taken sentence compared with the reply's speaker. Before and after #6898 the step took: Spanish 145 and 128 sentences (from the reply's speaker 112 and 115, from another 33 and 13); French 237 and 205 (right 187 and 189, another speaker 36 and 8, narration 14 and 8); German 998 and 969 (right 784 and 792, another speaker 197 and 160, narration 17 both). One French and one German sentence that were right now stay on the narrator.
- What the colon rule takes across a paragraph break, in the same test: Spanish 5 sentences from the reply's speaker and 6 from another; French 11, all from the reply's speaker; German 3 from it and 9 from another. The wrong ones are places where the tag was read as naming the wrong person: the one spoken to (`dijo a Sancho:`), or a capitalised word that the cast holds as a character. They were taken before #6888 too. No saved reply has a real take of this kind. Since #6902 a name behind a word for "to" or "with" (Spanish `a al para hacia con`, French `à au aux`, German `zu zum zur an gegen mit über nach`) is the person spoken to and not the speaker, if only listed articles, titles and similar words stand between, the name belongs to somebody in the cast, and the phrase is not part of a cast name (`Karl zu Falkenstein`, `Hans an der Heiden`, `Al Stone`); the other cast member named in the same tag is the speaker (`blankAddressees` in `tag-grammar.ts`). A tag whose name is not behind such a word is read as before. In the same test the wrong takes fall from 13 to 6 in Spanish and from 160 to 131 in German, and no right one is lost. German `und` is not a name. Accepted limits: `de` and `von` are no such words, so `El hermano de Vera dijo:` and `Der Bruder von Vera sagte:` still name Vera, as do `A la señora de Vera dijo:` and a surname with `de` or `von` before the verb (`Zu Karl von Weber sagte Anton:` names Weber); a person spoken to who is not in the cast is not recognised (`A Elena Salas dijo:` names Salas if only another Salas is in the cast), and a surname that the cast holds only for a relative names that relative (`—dijo a la señora Clara Montes:` with `Clara` and `Iván Montes`); a surname with `zu`, `an` or `à` that the cast holds without that word is taken for a person spoken to (`Karl zu Falkenstein sagte:` with `Karl Falkenstein`), and one that the cast holds with it is read as before (`Leise, sagte er zu Falkenstein:` names him); a title with a full stop ends the phrase (`dijo al Sr. Salas:` is read as before, and `Zu Dr. Berger sagte Anton:` still names Berger); behind a Spanish or French possessive the name stays the speaker (`A su madre Rosa dijo:` may be Rosa speaking); a title and a name are read as one person (`Con el doctor Diego contestó:` names nobody, and `Con el doctor Diego preguntó por Clara:` names Clara); and the check for speakers missing from the cast reports no unknown name behind such a word. A capitalised noun behind another word (`in militärischer Haltung sagte`) is still read as a name when the cast holds it.
- Both wrong cuts are places where the parser reads speech behind a dash as narration.

## Measurements

Present-day Russian fiction from several authors. The books and the labels are not in the repository. A **seam** is a place where speech and narration meet. A **wrong cut** is a cut where there is no seam.

The rules were written on 10 books. The other books were set aside before that and scored once the rules were done.

| | Tuning books, before | Tuning books, now | Set-aside books, before | Set-aside books, now |
|---|---|---|---|---|
| Seams found | 186 of 380 (48.9%) | 364 of 380 (95.8%) | 181 of 446 (40.6%) | 431 of 446 (96.6%) |
| Wrong cuts | 0 | 0 | 0 | 8 |
| Words on the wrong side | 17.6% | 1.9% | 16.8% | 1.9% |

**Rules 7 and 8**, and rule 12 inside a line, were added after the review of the pull request. Both sets of books were scored again after that, with no change. Of the 15,971 dash lines in the 10 tuning books, 2 are cut differently: one better, one neither better nor worse (it is wrong both ways).

**Tags read as speech.** The whole text of the set-aside books has 1,414 places where a common verb of saying follows a dash. The old parser read 18 of them as speech. After the first review fixes it is 4. The count takes only tags whose verb stands right behind the dash, so it says nothing about a tag with words before the verb. The rule for a verb of saying with its subject (rule 2) was added later, after looking at one of those 4, so the count is not an independent check of it. On the final code the count is 3, and the scores of the set-aside books in the table did not change.

**Tags the old parser started and this one reads as speech**, whatever their verb and wherever it stands. This count is on the 10 tuning books, with a stand-in cast: 6,155 places in 15,971 dash lines where the old parser starts a tag. Before the rule for a verb of saying with its subject, 22 of them were speech; now 17 are. All 22 were read by hand:

| | Before | Now |
|---|---|---|
| Lost tag: words such as an adverb phrase stand before the verb | 5 | 0 |
| Lost tag: the subject stands before the verb, behind a clause opener | 1 | 1 |
| Lost tag: the book lacks a dash behind it, and rule 8 takes the tag for a pause | 1 | 1 |
| No tag there: the speech, or the narration before it, goes on, and the old parser was wrong | 15 | 15 |

The same change cuts or names 7 of the 15,971 lines differently, all 7 better. The tuning score did not change.

Seven of the 8 wrong cuts are in one paragraph, where a character retells a dialogue.

**Tags lost against the old parser, set-aside books, final code.** Over their whole text (17,769 dash lines) the old parser starts 5,703 tags; the new one reads 42 of those places as speech. All 42 were read by hand: 29 are corrections (speech that goes on behind a dash, or a quoted title), 13 are real losses, 0.2%. Those have a tag that starts with an opener (`— Да? — и Игнат легко снял шапку. Он кивнул Вере.`), a verb with an object before its subject next to a second-person word or a relative clause (`— Смотри, куда идёшь, — напутствовал её сосед. Он кивнул.`), or a long paragraph with further quoted speech. The rules were not changed for them. The scores of both sets on the final code are those in the tables above.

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

**Rule 13** was added after the set-aside books were first scored. Both scores were run again on the final code and did not change; they use no cast, so they do not test this rule. Over the whole text of the 10 tuning books, with a stand-in cast taken from their tags, it recovers 153 more turns. All 153 are in book 22, which has many turns run together. About 45 of them were read, and all were real turns.

## Invariants to preserve

- `parseDialogueSpans` (`parser.ts`) leaves for `parseRuDialogueSpans` only when the language is `ru`. Output for every other language is unchanged, except rule 12 for Spanish and French.
- `splitEvidencedInteriorTurns` (`paragraph-recovery.ts`) keeps the length of the text, so no offset moves. Rule 13 applies to `ru` only.
- A cast member the model named for a piece of speech is not replaced because of a new cut. For a piece of narration, the narrator takes the place of that cast member only when the model's sentence has no dash in front (see the first known limit), or when the server cut the piece off the speech itself (#6841).
- A sentence cut by `splitLumpedDashLines` loses no character but the spaces at the cuts. No other language is cut.
- `runStructureEngine` can return more sentences than it was given. Code that pairs its result with the model's reply must not do so by index; `splitLumped: false` keeps one result a sentence.
- `narrator`, given by the model to narration inside a line, is not overwritten with the speaker of the line.
- `AUDIO_TAG_RUN` (`parsers/audio-tags.ts`) is the one pattern for voice cues beside a dash. The mock import in `src/lib/api.ts` builds its own copy of the merged-paragraph test from `AUDIO_TAGS` and must match `TURN_IN_PARAGRAPH` in `legibility.ts`.
- No text from the measured books goes into the repository.

## Known limits

- Speech that pauses at a dash is cut as narration when no tag follows and the piece looks like the author's words: `— Я… — забыла весло.`, `— Стой! — кто-то пришёл.`, `— Когда я вернулся, — дом уже сгорел.` Nothing in the line tells the two apart.
- A tag that opens with a clause opener and has no verb of saying with its subject behind it stays speech: `— Нет, — даже не взглянул на неё Игнат.`, `— Да, — это слово Вера произнесла шёпотом.` So does one whose subject is a common noun, when no comma closes the phrase before the verb: `— Да, — словно нехотя ответил лесник.`
- A tag with a second-person word stays speech when its subject is a common noun: `— Садитесь, — сказал старик, снова перейдя на «вы».`
- Behind a comma, `как всегда` and `как обычно` open a tag even when the verb is not one of saying, so speech that goes on is cut: `— Он не пришёл, — как обычно забыл.`
- Narration that opens with the word the speech broke off at is read as speech: `— Я… — я запнулся. — Я не знаю.`
- `— Куда? — спросили вы.`, narration to the reader, stays speech. The tuning books have no such line to test a rule on.
- **Narration that the model gave to a character stays with the character when its sentence keeps the dash.** In `— Снег. — Вера распахнула окно. — Бегом!`, with the middle sentence given to Вера as `— Вера распахнула окно.`, `cross-examine.ts` still takes it for a line of dialogue and marks it for review (`dash-line-keep-flag`). The prompt asks for the text word for word, dashes included, so this is a normal answer. The old parser did no better. With the short stage-2 format the server cuts the text and always keeps the dash, so there "keeps its dash" is always so. On a real book it happened to 1 of 235 narration pieces in the short format (see "Real-book acceptance").
- Rule 8 needs a verb of saying in the tag. In `— Я… — забыла, — просияла Элли.` the tag is still read as speech. So is a tag whose speaker is not in the cast, when the pause before it has more than one word (`— Я… — забыла весло, — сказала соседка.`).
- A narration piece without a finite verb is read as speech, and the pieces after it can then go wrong too.
- A `чтобы` or `не` clause before the verb, behind a comma, stays speech.
- A piece with a pronoun subject behind a comma stays speech when no comma and dash close it.
- Narration that introduces speech with a colon and dash is not read when the paragraph does not open with a dash.
- A character who retells a dialogue inside a line can be cut wrongly.
- A female name that does not decline and ends in a consonant (`Элис`), as the object of a masculine verb, can be taken for the speaker, but only weakly.
- Narration that goes on behind a comma and dash after other narration can be read as speech, and a quoted thought around a tag as narration.
- Where a book has many turns run together in one paragraph, the parser holds back.
- In a full reply, narration inside one sentence with the speech still stays in the character's voice ([#6841](https://github.com/dudarenok-maker/Castwright/issues/6841)) when
  - the chapter is under the 80% alignment floor or has line breaks inside its paragraphs;
  - the model changed the text, or the sentence covers more than one paragraph;
  - it looks retold but is a real tag: `— «Чайка», — сказала Вера.`, or `— Идём, — сказал я.` in a chapter where few or no plain paragraphs have a first-person word.
- A retold dialogue with a full tag and no quotation marks (`— Он пришёл. — Уходи, — сказал старик. — Я и ушёл.`) is cut as if the tag were the narrator's.
- Quotations in guillemets inside a narration paragraph, and other sentences outside dash lines that hold speech and narration, are not cut (30 in the 60 passages).
- A chapter counts as having lines that break inside its paragraphs only from 8 such lines on. In a shorter one, a line that stands one line break from its tag stays on the narrator (#6888, #6898).
- A long sentence that the chapter repeats after a tag can be placed on its first copy. If it starts a new paragraph, it can still go to the tag's speaker, as before #6888.
- A line and its “he said” printed as two paragraphs: the line stays on the narrator (#6898).
- By the code, rule 13's gap also exists in Spanish and French ([#6804](https://github.com/dudarenok-maker/Castwright/issues/6804)).

## Test plan

### Automated coverage

- `server/src/analyzer/dialogue-structure/ru-dash-seams.test.ts`: where narration starts, where speech resumes, what stays speech, the tag behind a pause, voice cues inside a line, who speaks, turn-taking, and what the structure engine makes of the model's answers.
- `server/src/analyzer/dialogue-structure/tagged-dash-lines.test.ts`: voice cues beside the dash in ru, es and fr, for every reader of such a line.
- `server/src/analyzer/dialogue-structure/paragraph-recovery.test.ts`: turns ending in `!`, `?`, `…` and `?..`, and lines that must stay whole.
- `server/src/routes/analysis.ru-lumped-lines.test.ts`: full replies with speech and tag in one sentence: where they are cut, ids and fields, what stays whole, sentences that only touch their tag, narration kept by the recovery step, six other languages, and a chapter through `attributeChapterStage2`.
- `server/src/routes/analysis.ru-recovered-lines.jobs.test.ts`: both jobs from the reply to the finished script, and a run resumed from the cache.
- `server/src/routes/analysis.recovered-next-paragraph.test.ts`: the lines before and after a tag in Russian, Spanish, French and German: the paragraph before and after, a colon, the next chapter, repeated texts, wrapped lines, engine off, and English.
- `server/src/analyzer/attribution-eval/run-eval.test.ts` and `scripts/tests/paragraph-degradation-ab.inner.test.mts`: the two tools that pair the reply with the stored sentences.
- `server/src/analyzer/dialogue-structure/parser.test.ts`: the older Russian cases. Two of them changed their expected spans.
- `src/lib/api.mock-import-notice.test.ts`: the mock import counts turns beside a voice cue.

All test sentences are invented.

### Manual acceptance walkthrough

1. Analyse a Russian book with dash dialogue again.
2. On the Manuscript page, look at lines such as `— …, — сказал он и сел. — …` → both outer parts are on the same character. The middle part is on the narrator, unless the model gave it to a character and kept its dash (the first known limit); then it is on that character, marked for review.

### Real-book acceptance (on-box row B115, since removed from the register)

**Run on 2026-12-30** ([observations](../../testing/onbox-2026-12-30/6593-russian-book.md)): a present-day Russian novel, 3 chapters, `qwen38-cw-iq3-80k`, short format, server `66d353210`. The analysis finished. In the 12 sections answered in the short format 234 of 235 narration pieces inside dialogue lines were on the narrator; the other one was on a character with its dash kept (0.4%, so the first known limit does not need work on this book). In the 2 sections redone in full it was 2 of 38 ([#6841](https://github.com/dudarenok-maker/Castwright/issues/6841), since fixed: see "Full replies"). Speech was all on one character in 255 of 255 lines. Of 110 lines with a tag naming a cast member, none had its speech on another character. The steps that were run:

1. On a scratch copy of the workspace, with the structure engine on and `allowCloudFallback` off, analyse at least 3 chapters of a present-day Russian novel with dash dialogue. Record the model, the build and the number of chapters. Never write down the title, author or path.
2. Take all dash lines in which the parser finds narration, or 100 at random when there are more. For each, look at the stored sentences and count:
   - narration pieces on the narrator, and on a character; of the second, how many keep their dash;
   - lines whose speech pieces are all on one character, and lines where they are not;
   - lines with a tag that names a cast member, and how many of these are on another character.
3. **Expected:** a tag such as `— сказала Вера.` is on the narrator, the speech around it on the character it names, and no speech is on the narrator because of a cut. For narration on a character with its dash kept, record the share: it decides whether that known limit needs work.

## Out of scope

The choice of stage-2 format is not decided here. The short format was compared with the full one on Russian passages by blind reading, with the tooling and the rule of plan 308, on 2026-12-30: `ru` is in `UNIT_LANGUAGES` for the local engine, and stays on the full format on Gemini and on an OpenAI-compatible endpoint. Figures and limits: [plan 308](308-stage2-format-matrix.md#russian-on-the-local-model-2026-12-30-6593).

## Ship notes

Shipped 2026-12-31. Merge commits:

- #6805, `47b0a32d7`, 2026-12-30: the parser rules.
- #6837, `d56ccecad`, 2026-12-30: the short format for Russian on the local model; closed #6593.
- #6875, `a240297d6`, 2026-12-31: full replies cut too (#6841).
- #6900, `2d95648dd`, 2026-12-31: the next paragraph's line (#6888).
- #6914, `69ffb4713`, 2026-12-31: the line before a tag in the next paragraph (#6898).
- #7010, `33329011a`, 2026-12-31: the person spoken to is not the speaker (#6902).

**What differs from the plan:** the plan began with the parser. The server's cut of full replies and the fixes around a tag in the next or previous paragraph were added to it afterwards.

**Follow-ups left:** the cases under "Known limits". The Spanish and French gap named there (#6804) was fixed by #6873 (`827c04737`). Russian stays on the long format on Gemini (not measured, private passages), on an OpenAI-compatible endpoint (not measured; [#7159](https://github.com/dudarenok-maker/Castwright/issues/7159) (srv-106)) and in chapters with line breaks inside their paragraphs ([#7158](https://github.com/dudarenok-maker/Castwright/issues/7158)). All the places where the long format is still used: [plan 298, "Ship notes"](298-stage2-compact-output.md#ship-notes).
