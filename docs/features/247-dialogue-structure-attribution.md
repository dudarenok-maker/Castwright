---
status: active
shipped: null
owner: null
---

# 247 — Dialogue-structure attribution: deterministic evidence engine, derived confidence, targeted escalation (srv-59)

> Status: active (deterministic engine + escalation + provenance land first; script-review inbox
> annotations are sequenced after the concurrent script-review-persistence PR merges — see
> "Delivery sequencing" below; **on-box acceptance RUN 2026-08-06 — flagged 6,568 vs the ≤~500
> target, because only 1 of 5 measured chapters cleared the 80% alignment floor; where the engine
> did run it hit the target at 488. The aligner, not the engine, is the bottleneck —
> [#2187](https://github.com/dudarenok-maker/Castwright/issues/2187). See "Acceptance RESULT" below.
> Target 1's `flagged ≤ ~500` bar was itself unsound (absolute over chapters varying 3× in
> length) and was re-specified 2026-08-11 via #2253 into the 1a legibility / 1b engine-health
> criteria below — see "Targets" and
> `docs/superpowers/specs/2026-08-11-dialogue-convention-invariant-design.md`.**)
> Key files: `server/src/analyzer/dialogue-structure/{types,parser,windows,aligner,cross-examine,escalation,name-matcher}.ts`,
> `server/src/analyzer/dialogue-structure/lang/{en,es,fr,de,ru,index}.ts`, `server/src/routes/analysis.ts`
> (`attributeChapterStage2`), `server/src/config/registry.ts` (`analyzer-structure` group),
> `server/src/workspace/scan.ts` (`analysisProvenance`), `server/src/routes/script-review.ts`
> (`buildScriptReviewChapterInbox` — evidence annotations, sequenced follow-up)
> URL surface: none (server/analyzer-only; no frontend change)
> OpenAPI ops: none (additive `state.json` field only, not part of the OpenAPI contract)

## Benefit / Rationale

- **User:** Full-book dialogue attribution — worst today on Russian, but shared across every
  supported language (en/es/fr/de/ru) — becomes fixable in one triage sitting instead of
  unreviewable. A line the model left without a speaker takes the one the text's tag names before
  the user ever looks; where the model named a cast member and the evidence disagrees, or the
  evidence can't decide, the line lands as an honestly-low-confidence flag
  in the existing manuscript low-confidence navigator, which today never fires at all (every one
  of 14,065 sentences on the measured book self-reported confidence ≥ 0.8).
- **Technical:** Model self-reported confidence is discarded and replaced with a derived value
  computed from observable structural evidence — the June 2026 plan-221 lesson generalized from
  one rule (`applyNarratorDefault`) to a full evidence engine. No per-model prompt tuning; the
  engine is model-independent by construction.
- **Architectural:** A new pure-code module family (`server/src/analyzer/dialogue-structure/`)
  slots into one existing seam (`attributeChapterStage2`, replacing the old
  `applyNarratorDefault` call) with zero schema changes downstream — sentence `characterId`/
  `confidence` were the only mutated fields until #1984 D18 added a third, additive/optional one:
  `priorCharacterId` (the id an overwrite replaced), written by both `applyNarratorDefault` and
  `crossExamine` alongside their existing `characterId` write. Optional and absent by default, so
  fold/reconcile/persistence/OpenAPI shapes are unaffected for any reader that doesn't know the
  field. Two small additive provenance fields on `state.json` close a forensics gap (nothing
  previously recorded which analyzer/model produced an analysis).

## Architectural impact

- **New seams / extension points:**
  - `LanguageConventions` table per language (`dialogue-structure/lang/{en,es,fr,de,ru}.ts`),
    keyed off the book's already-resolved `opts.stageCall.language` — no new opts field. An
    unsupported/unknown language resolves to an empty table, so the parser emits no evidence and
    the cross-examiner falls back to the narrator-default path (model confidence passed through).
    **Since #2245 that fallback is a pass-through — with no table there is no basis to judge, so
    nothing is demoted — which is the OPPOSITE of pre-engine output, not byte-identical to it**
    (pre-engine demoted every non-spoken line). This is a default-path change: the
    `structure.enabled && conventions` guard fails on the null table whatever the knob says. See
    invariant 4.
  - Four new registry knobs under a new `analyzer-structure` group (`server/src/config/registry.ts`
    lines 1062-1103) — see "Registry knobs" below.
  - `state.json` gains an optional `analysisProvenance` block (`server/src/workspace/scan.ts`) —
    additive, no `CURRENT_STATE_SCHEMA` bump, no reader requires it.
- **Invariants preserved:** the Wave A narrator-default rule (plan 221) is absorbed into the
  cross-examiner as one rule among several — its behaviour is kept (tag/beat span → narrator,
  first-of-run clamp to ≤0.5) and its self-inflicted bug (demoting a dash-continuation sentence
  that has no leading dash of its own) is fixed by the continuation exemption (see "Invariants to
  preserve" below). Sentence schema (`SentenceOutput`) gained one additive, optional field since
  this plan shipped — `priorCharacterId` (#1984 D18) — written by `applyNarratorDefault` and
  `crossExamine` on an overwrite; absent otherwise, so pre-#1984 readers are unaffected.
- **Migration story:** none needed — every new field is additive/optional
  (`analysisProvenance`, `structureReport`). A book analysed before this engine shipped simply
  has no `analysisProvenance` block; the book-state GET route already tolerates that (pinned by
  a dedicated back-compat test, see Test plan).
- **Reversibility:** one registry kill-switch, `analyzer.structure.enabled` (env `STRUCTURE_ENGINE`,
  default `true`). Flipping it off returns to the `applyNarratorDefault`-only path — no longer
  *byte-identical* to pre-engine behaviour since #2245, which made that path read the book's own
  conventions table instead of one language-blind regex bundle (so e.g. an English leading dash is
  narration there now, and a no-table language is left alone rather than demoted wholesale).
  Escalation has its own independent off-switch
  (`analyzer.structure.escalation` = `'off'`).

## Invariants to preserve

Numbered rules a refactor must not break, each citing the enforcing file/line as of this plan
(commit `473b1a60`, task 12 — see the plan's ledger at `.superpowers/sdd/progress.md` for the
full commit history):

1. **§5.3 decision-matrix ORDERING is the contract, not the exact numbers.** The confidence
   constants live in exactly one block, `CONFIDENCE` in
   `server/src/analyzer/dialogue-structure/cross-examine.ts:20-36`:

   ```ts
   export const CONFIDENCE = {
     TAG_CONFIRM: 0.95,
     TAG_CORRECT: 0.9,
     TAG_KEEP_FLAG: 0.6,
     TAG_SPAN: 0.9,
     PRONOUN_CONFIRM: 0.85,
     PRONOUN_CORRECT: 0.8,
     PRONOUN_KEEP_FLAG: 0.6,
     ALT_CONFIRM: 0.8,
     ALT_CORRECT_FLAG: 0.7,
     ALT_KEEP_FLAG: 0.6,
     UNANCH_NAMED_FLAG: 0.65,
     UNANCH_NARR_FLAG: 0.5,
     LUMPED_FLAG: 0.65,
     NARRATION_CONFIRM: 0.95,
     NARRATION_DEMOTE: 0.9,
     UNALIGNED_CAP: 0.74,
   } as const;
   ```

   The invariant future changes must preserve: `tag-name` evidence outranks `tag-pronoun`, which
   outranks `alternation`, which outranks `unanchored` — and every flag-worthy case (anything the
   evidence could not prove) lands strictly below the manuscript view's existing `< 0.75`
   low-confidence triage threshold. Tuning the exact numbers is fine; reordering the tiers is not.
2. **A tag never replaces a cast member the model named (hard invariant, #6492, owner decision
   2026-12-27).** When a *strong* `tag-name` disagrees with a model speaker that is on the roster
   and is neither `narrator` nor an unknown bucket, the model's speaker stays and the line is
   marked for review (`tag-keep-flag:<model>-vs-<tag>`, bucket `flagged`, `TAG_KEEP_FLAG` 0.6).
   When the model named `narrator`, an unknown bucket or nobody in the cast, the tag still fills in
   the speaker (`tag-correct`). All languages, both reply formats. Escalation neither queries nor
   marks a `tag-keep-flag` line, so the mark costs no model call, and it never fills a line that
   has a `tag-name` speaker. When the current speaker is a cast member, script review is told
   `structure names <Name>` (keep the current speaker unless the text clearly shows otherwise)
   instead of `tag→<Name>`, whether the evidence is a tag, a pronoun or turn-taking.
   `char-narrator` counts as the narrator, like `narrator`.

   Why: on the #6180 saved replies for 120 labelled English passages (54,923 spoken words),
   replacing was nearly always wrong. Right speaker before -> after this rule: local long
   89.87 -> 92.07, local short 91.04 -> 93.79, Gemini long 91.61 -> 94.21, Gemini short
   89.66 -> 92.16.

   Chinese, the same saved replies (long format, local model, 2,984 spoken lines): the engine
   changed the model's speaker on 905 lines before #6491, on 37 with #6491 and on 5 with this rule
   too. On spoken lines where the local and Gemini models agree, it keeps that speaker for 98.0%
   with #6491 and 99.9% with both (passages #6491 was not tuned on: 97.9% and 100%). Chinese has
   no labels, so this counts lines kept, not lines right. Newly marked lines per 1,000 spoken
   lines: English novels 25 to 32, German 40 to 54, Chinese 11 to 18, other groups 1 to 11.
   Russian was not measured.

   > **Updated 2026-07-21 (deterministic tuning — spec/plan
   > `docs/superpowers/{specs,plans}/2026-07-21-attribution-deterministic-tuning*`).** The
   > invariant of that time (a tag force-corrects any disagreement) was limited to *strong* tags;
   > #6492 above then removed the replacement of a cast member altogether. A `tag-name` minted from a **beat-only
   > quote-paragraph narration gap** (e.g. `"Stop." Anton frowned.` — a beat verb, no speech
   > verb) is marked `speaker.strength: 'weak'` in the parser (A1). A weak tag the model
   > **disagrees** with now **keeps the model id and flags** (`tag-weak-keep-flag:<model>-vs-<tag>`,
   > bucket `flagged`) instead of force-correcting (A2); a weak tag the model agrees with still
   > confirms. Absence of `strength` = strong = the immutable behaviour above (a speech-verb tag
   > and the dash/quote-interior beat tag the Russian/German `кивнул`-style cases rely on stay
   > strong). Escalation's rejection rule was also **generalized** (E-core): escalation may now
   > only *fill* a genuinely-unresolved `unanchored-narrator` placeholder and never overwrites
   > **any** committed named answer (not just a `tag-name`), grounded with confident (≥0.8)
   > neighbour anchors (E1). On-box averaged eval (qwen36-cw-iq4-32k, 3 runs) recovered the
   > escalation regressors — ch46 +11.1, Coalfall +4.6 vs the prior baseline, no fixture regressed.
3. **Continuation exemption (hard invariant).** A sentence inside a speech span — e.g. the
   second sentence of a multi-sentence dash-utterance, which has no leading dash of its own — is
   classified as *speech*, not narration: it inherits the enclosing span's speaker/evidence and is
   exempt from the narrator-default demotion. This closes a bug in the shipped Wave A heuristic
   (`isSpokenLine`, which re-classified from the bare sentence text and could wrongly demote a
   continuation). Enforced structurally: `decideSentence` (`cross-examine.ts:225-258`) only ever
   reaches `decideNarrationOnly` (the demote path) when NO aligned span is `kind: 'speech'` or
   `kind: 'tag'` for that sentence — a continuation sentence aligns inside the same `speech` span
   as its opening sentence and therefore never falls through to the demote branch. Regression-
   pinned in `parser.test.ts` (multi-sentence utterance cases) and end-to-end in
   `analysis.structure-fixture.test.ts` (assertion 3, the multi-sentence utterance test — the
   continuation is explicitly asserted `!== 'narrator'`).
4. **Engine-OFF → byte-identical to a plain `applyNarratorDefault` call; unsupported-language →
   pass-through, no demotion (#2245); below-alignment-floor → flag-only (correction disabled).**
   Three independent fallback paths, all safe, but not all the same output:
   - `analyzer.structure.enabled = false` (env `STRUCTURE_ENGINE=0`): the engine does not run at
     all; `attributeChapterStage2` falls back to the pre-engine `applyNarratorDefault` call, now
     with the book's own conventions table (#2245 decoupled conventions resolution from this
     knob, so turning the engine off no longer discards the language). Pinned by a dedicated
     `toEqual` test comparing the two code paths (task 8).
   - Unsupported/unknown book language: `conventionsFor` resolves to `null`, so the engine's
     `structure.enabled && conventions` guard fails before `parser.ts` ever runs, and the ELSE
     branch's `applyNarratorDefault(sentences, null)` call is a pass-through: with no conventions
     table there is no basis to judge spoken vs. narration, so nothing is demoted — the sentence
     list is returned by reference, untouched.
   - Alignment rate for a chapter falls below the floor (`analyzer.structure.alignmentFloorPct`
     concept from spec §5.2, default 80%): `crossExamine`'s `flagOnly` branch
     (`cross-examine.ts:264, 77-85`) disables correction chapter-wide — every sentence passes
     through via `flagOnlyDecision`, keeping the model's own id and only capping confidence at
     `UNALIGNED_CAP` (0.74). This is a distinct third behaviour, not byte-identical to the other
     two (the model's id survives uncorrected instead of being demoted to `narrator`). Escalation
     (§6) is also skipped entirely below the floor — a misaligned engine must never rewrite
     attributions, and escalation is a rewrite (`attributeChapterStage2`,
     `server/src/routes/analysis.ts`, gates the escalation block on `!examined.report.flagOnly`).
5. **`lumped` entries are never auto-corrected.** When one model sentence spans both a speech
   span and a tag/beat span, the engine cannot un-lump it (retagging the whole entry to the
   speaker would voice the tag words too) — it keeps the model's id, flags it, and stamps
   `LUMPED_FLAG` (0.65). See `decideSentence`'s `as.lumped` branch (`cross-examine.ts:239-244`).
6. **In Chinese a tag that ends in a colon introduces the speech after it (#6491).** Chinese
   names the speaker first (`X道：“…”`). For a language that sets `colonAddresseeMarkers` (only
   Chinese), `anchorSpansFromTags` does this with such a tag:
   - it names the speaker of the following speech, from its last clause only (`、` does not end a
     clause); a name behind a marker (`A对B道：`, `A对着B道：`, `A告诉B：`) is the person
     addressed, as is a list behind the marker (`A对B、C道：`, joined by `、`, `和`, `与`, `跟` or
     `及`), and a clause that names nobody leaves the speech to the model;
   - it does not anchor the speech before it, unless that speech ends in a comma and stands
     behind no colon of its own. It then reads its first clause (`“走吧，”王明说道，李华答道：“好。”`
     gives the first speech to 王明; in `王明说道：“好，”李华答道：“是。”` the first stays 王明's);
   - an earlier tag's continuation does not take the speech that stood before it, and ends at
     any gap that ends in a colon, with a listed speech verb or without (`李华：“好。”`).

   Every other language anchors as before #6491, colon or not. Not covered: a colon tag alone at
   the end of a paragraph with the speech in the next one anchors nothing (anchoring is per
   paragraph); only the listed addressee words are recognised (`叫`, `吩咐` are not); a tag
   without a colon still takes a speech ending in a comma from the colon tag in front of it
   (`王明说道：“走吧，”李华叫来小二。` gives it to 李华, as before #6491); a list of addressed people with a name outside the roster or a pronoun in it
   still gives a later name of the list; a title that ends in a marker character hides the
   speaker (`顾问李华说道：`). The colon test is `endsInColon`, shared with the tag-clause guard (#2427).

6. **A tag inside a line (es, fr, #6493).** `TAG_OPEN` wants punctuation before the dash, so
   `—X —dijo Y—. Z` and `X, dit Paul, Z` were one speech span. `inlineTagCuts` (`parser.ts`) cuts
   there for `es` and `fr` only, and only where the clause opens with a tag verb. A Spanish tag that
   no dash closes ends with its first sentence, and is not cut at all where a question or an
   exclamation comes first: a lost closing dash would otherwise hand speech to the narrator. Such a
   tag span carries `noAnchor`: it names no speaker (anchoring on it was measured on saved replies
   to seed alternation that turned narration into speech). Where `TAG_OPEN` cuts at the same place
   (`—¡Ya!—gritó Ana.`), its tag is the one kept, and it names its speaker as before.
   **The pieces around a tag are one turn** (`sameTurn` on the later piece) where the tag carries
   `noAnchor`, where only these cuts resume the speech behind it, or where the older verb lists do
   not hold the tag's verb (that line was one piece before the cuts). What the line's own tags say
   about one piece holds for all of them, and is shared before an earlier tag reaches forward;
   `resolveWindows` alternates over turns, not pieces. Speech resumed behind a full stop after a
   `TAG_OPEN` tag whose verb the older lists hold (`? —preguntó. —Z`) is still its own turn. A
   `noAnchor` tag does not end the reach of an earlier tag. Both the structure engine and the
   stage-2 unit builder read these spans.

7. **A subject pronoun at the speech verb is the speaker, in English only (#6679).** In
   `When the Rabbit came near her, she said` the name is not taken, and in
   `"Come in," he said. Alice opened the window.` neither is the name behind the verb (the pronoun
   must stand directly before a speech verb, with no name in front). `findSubjectName` returns the
   pronoun that stopped the name, and the line's pending pronoun is that one, not the first one in
   the tag (`He turned to Alice, and she said` is female). The window then settles it. Where the
   pronoun closes a clause opened by a subordinator, the name behind that clause's comma keeps the
   line if a speech verb follows it in the sentence (`When he asked, Alice quietly said`, #6718;
   `subordinators`). A second sentence does not (`he asked. Alice said`). Opt-in
   (`pronounBeforeVerbIsSubject`, set in `lang/en.ts` alone). German, tried with the first half of
   the rule, lost more right names than it removed wrong ones, mostly because the pronoun refers to
   the dropped name; French also matched a pronoun behind a preposition (`vers elle`). German,
   Spanish, French and Russian therefore still take the name.

8. **A word that names the owner is not a name (#6680).** In a name or alias, a word ending in
   `'s` or `’s` (any case), or in `s'` or `s’`, that is not the last word is left out of
   `buildNameIndex` (`Alice's Sister`, `James' Wife`). Indexed, `alice` belonged to two characters
   and was dropped for both. A one-word name such as `Fagin's` is its own last word and stays. In
   a tag, `findSubjectName` passes over an owner only where the next word belongs to another
   character's name or alias (`said Alice's sister` goes to the sister). `buildNameIndex` stores
   every owner and owned phrase of a name or alias (`owned`), looked up first, and the start of a
   longer phrase names nobody (`Alice's old friend` beside `Alice's old nurse`, #6718), so this
   holds where the owned word is shared (`Tom's Sister` beside `Alice's Sister`), lowercase in an
   alias, or under three letters (`Alice's Pa`), and where the owner is not in the cast (`The
   Neighbours' Servant`). Two characters called by the same pair leave the owner unnamed. Every
   other possessive is read as before, so `Tom's shout startled Alice` stays Tom's line, and so does
   a longer phrase (`Alice's elder sister`).

9. **A speech or beat verb counts only at the start of a word (#6681).** `hasStem` in
   `verb-stems.ts`, shared by the parser and paragraph recovery, was a substring test, so `ask`
   was found in "basket" and `add` in "ladder", and narration beside a quotation became a tag. In
   English, German, Spanish and French no letter may now stand directly before a stem; a dash, a
   quotation mark or an apostrophe may. So a speech verb that holds a stem later in the word is a
   stem of its own (German participles and separable verbs such as `gemurmelt` and `zurief`,
   Spanish `argumentó`, French `rajouta`, English `recalled`). A stem ending in `$` is a whole
   word, for forms that open an ordinary word (`rassura$` beside `rassurant`, `lamenta$` beside
   `lamentable`). The de, es and fr lists were filled from the word forms that the substring test
   found in the public-domain books of those languages. They are not exhaustive: a missing form
   names nobody, and in a dash line the tag then stays inside one unsplit piece of speech.
   German puts a participle or separable verb at the end of its clause, where the nearest name is
   often the person spoken to (`hatte Anna zu Tom gesagt`), so a verb that only an added German
   stem matches takes the first name of its sentence (`firstNameVerbStems`). French does not set
   it: the one book line it moved got worse. The Spanish `-ría` forms are beat verbs, as weak a
   sign as the `rí` that found them before. French
   writing verbs (`écrivait`, `écrivit`) are not listed, though `cri` was found inside them. Chinese has no word spaces, so the words in `nonSpeechWords`
   (知道, 道路, 问题 and others, set in `lang/zh.ts`) are taken out of the text before the search,
   except where a cast name ends inside the word (`林小小说`). Russian builds speech verbs with a
   prefix (`проговорил`) and Japanese has no word spaces, so both keep the substring test.

**A quoted line followed by a shared speech verb (es, fr, ru, #6706).** The embedded-quote rule
(#6028) reads its own verb lists, so `«Entra», argumentó Ana.` was narration. It now also reads
`speechVerbStems`, but only as the first word after the closing mark: before the run those
stems match `contra` or `crime`. Figures:
[the calibration](../testing/6028-embedded-quote-calibration.md), "#6706 re-measure".

**Figures for 7 to 9**, on the labelled English passages (strong and weak names together, final
rules): right names 910 → 999, wrong names 121 → 83. Of the lines that lost a name and now carry
a pronoun, its gender matches the labelled speaker in 27, differs in 6 and cannot be told in 1.

10. **The engine reads the chapter without its voice tags (#6708).** The importer writes
    `AUDIO_TAGS` (`[emphatic]`, `[excited]`, ...) into the stored text and a reply mostly drops
    them, so tagged sentences did not align and a tag-heavy chapter fell below the floor.
    `stripAudioTagsKeepingLines` (`parsers/audio-tags.ts`) removes them on both sides:
    `structureText` (engine, script-review evidence, quoted-speech check), the health measure's
    chapter body, and the sentence text in `alignSentences`, `locateSentenceRanges` and the
    dash-marker test. `AUDIO_TAG_CUT_RE` is the one definition of what goes with a tag: the one
    space behind it (the importer adds exactly one, so the text's own spaces stay), the whole line
    where a line holds only tags, and the space in front where a tag is typed before a closing
    quote. No other line break changes. The short format's `cutTags` uses the same rule, so
    `was[emphatic]  very` is saved and spoken as `was very`. Saving sentences
    (`extractInlineEmotion`) is different on purpose: a tag becomes a space, so `“[excited] Run!”`
    is saved as `“ Run!”`, which is what the Generate view hashes for the tagged text kept in
    `manuscript-edits.json`; changing it alone would mark every such chapter edited after every
    render. The aligner takes that space out only where the chapter does not hold the sentence as
    saved and does hold it without. **Every span offset,
    escalation snippet and `narratorSpoken` text belongs to that tag-free text, never to the stored
    body** (`scripts/paragraph-degradation-ab.mts` slices with them too). The stored text, the model prompts for stage 2 and the text sent to the voice engine
    keep their tags. Bracketed words that are not in `AUDIO_TAGS` stay. `annotateSceneBreaks`
    (`analyzer/scene-breaks.ts`, #1679) does the same for the scene-break flags; its offsets
    never leave it.
11. **Names in a tag (#6700, #6701, #6705, #6717, #6718, #6713).**
    - Chinese lists traditional verb forms beside the simplified ones.
    - A cast name holding an apostrophe (`O'Shea`, `d'Artagnan`), straight or curly, is one word;
      any other apostrophe still ends a word.
    - An article (`articles`; en, de, es, fr) is no name stem when the name has other words.
    - A title (`titles`) standing before a capitalised word that is none of its holder's names
      names nobody (`said Captain Hall` beside `Captain Dale`). A holder with no other name word
      may be the person meant, and a title alone names as before. `of`, `von`, `de` and the
      like are read past only where the holder's name has that particle (`the King of Spain`
      can be King Philip). In German, another cast member's name behind the title ends the
      title only where the clause ends there (`sagte Frau Holz.`, not `rief der Kommissar
      Anna zu`). Spanish lists no titles.
    - A German sentence does not end at the dot of an abbreviation, initial or number, or before
      a lowercase word. Where the verb's sentence names nobody, the first name of the last
      sentence that does is taken. The German `abbreviations` list is also read by the stage-2
      unit builder and the wrapped-line test.
    - In English (`phrasePrepositions`), where the nearest name before the verb stands in a
      phrase, between the commas behind the subject, or is the object in `… X and said`, the
      first name or subject pronoun of the sentence is taken. A phrase ends at punctuation,
      and the object rule does not reach past a comma, `then` or a subordinator. Not after a
      relative pronoun (`at Ben, who said`), nor where a name stands directly behind the verb.
    - German knows one shape of this (`lookerVerbs`): `Anna sah Tom an und sagte`. No labelled
      German text shows that more of the English rule gains anything. Spanish and French are
      unchanged.

    On 18 labelled English novels (31,734 spoken lines), tag only: right 8639 → 8667, wrong
    915 → 861; after turn-taking: right 9257 → 9324, wrong 1532 → 1477. On the labelled English
    passages: right 999 → 1002, wrong 83 → 74.

12. **Words that are not speech tags (#6720).** A possessive or demonstrative that opens a
    name of two or more words is no name stem (`determiners`). Chinese storyteller openers
    (`却说`, `话说`, `且说`) are no verb at a line start or after `。！？!?…` where a cast name
    (perhaps behind `那` or `这`), `当下`, `当日` or `看官` follows and the text ends in no
    colon; anything else (`话说出口`) keeps the verb. Words such as `左右` between an
    addressee marker and a name do not hide the marker. A short piece in the primary marks is
    a term, and stays narration, only with a sign of one: `号`, `之文`, `之义` or `的告示` behind it,
    or `名曰`, `匾`, `上写` or `写着` in front. A piece counted with `字` needs a word of
    writing or reading right in front (`写下`, `刻着`, `看着`, `盯着那个`), or `匾`,
    or `字样` behind. With a speech or beat verb in its sentence it stays speech. In doubt it
    is speech: the narrator reads a term, so a wrong one overrules a model that had the
    speaker.
    English `yell` is matched as whole words. In a tag, a preposition that is a word of the
    name (`Duke of Marlow`) opens no phrase, and `l'homme` is the cast's `Homme` where there
    is one.
    On the same novels as item 11: wrong names from tags 861 → 830, right ones 8667 → 8671.

## Registry knobs (all under the new `analyzer-structure` group, `server/src/config/registry.ts:1062-1103`)

| Key | Env var | Type | Default | Help |
|---|---|---|---|---|
| `analyzer.structure.enabled` | `STRUCTURE_ENGINE` | boolean | `true` | Deterministic dialogue-structure pass that checks attributions against speech tags and derives honest confidence. Off = pre-engine behaviour. |
| `analyzer.structure.escalation` | `ATTRIBUTION_ESCALATION` | enum (`off`\|`local`\|`cloud`) | `'local'` | Second-pass re-query of unresolved dialogue windows: `'local'` uses the configured analyzer, `'cloud'` the Gemini-API Gemma model, `'off'` disables. |
| `analyzer.structure.maxWindowsPerChapter` | `ESCALATION_MAX_WINDOWS_PER_CHAPTER` | integer, min 0 | `120` | Cap on re-queried conversation windows per chapter. |
| `analyzer.structure.maxWindowsPerBook` | `ESCALATION_MAX_WINDOWS_PER_BOOK` | integer, min 0 | `600` | Cap on re-queried conversation windows per full-book analysis. |

Escalation defaults to `'local'`, not `'off'` — the spec's §5.4 measurement (below) showed the
deterministic passes alone leave an unreviewably large residue on dialogue-dense prose, so the
targeted local re-query is part of the standard pipeline, not an opt-in extra. Escalation never
blocks analysis completion — on budget exhaustion the remaining flags simply stand.

**Wiki documentation is owed separately** — see the implementation report's "Wiki rows" section
for the four ready-to-paste Advanced-Settings rows; this repo's `docs/wiki/Advanced-Settings.md`
mirror was deliberately NOT edited in this PR (see that report for why).

## Delivery sequencing

This spec has two independent halves that ship in the same PR but are NOT built in the same
order:

1. **The deterministic engine + targeted escalation + provenance** (parser, aligner,
   cross-examiner, escalation selector/runner, registry knobs, `attributeChapterStage2` wiring,
   `analysisProvenance`/run-report persistence) is fully independent of any other in-flight work
   and lands first (tasks 1–9b, 11–12 in the implementation ledger).
2. **The script-review inbox evidence annotations** (`buildScriptReviewChapterInbox` gaining an
   optional `[structure: …]` per-sentence suffix, spec §7) reuse ① verbatim and add no new model
   passes, but `server/src/routes/script-review.ts` is a **shared file** with the concurrent
   `2026-07-09-script-review-persistence-design.md` thread. This half is deliberately sequenced
   AFTER that persistence PR merges to `main`, to avoid a rebase collision on the same call site
   (`runScriptReviewJob`'s `buildScriptReviewChapterInbox` invocation). Until that lands, a
   chapter's script-review inbox renders exactly as it does today — the annotation is additive
   and only appears where structure disagrees with the current attribution or the line is
   unanchored, so a chapter with no annotations stays byte-identical (same additive pattern as
   the existing fs-64 prior-exchange block).

**Known staleness interaction** (named here so it isn't rediscovered as a bug): this engine
changes sentence `characterId` at analysis time, so a persisted `reattribute` finding generated
*before* the engine ran can become redundant or unappliable when replayed against corrected
attributions. That is ordinary finding-staleness under the persistence spec's own invalidation
rules — expected behaviour, not data loss.

## Test plan

### Automated coverage

- Vitest server, per-unit, colocated under `server/src/analyzer/dialogue-structure/`:
  - `name-matcher.test.ts` — Russian case-form stemming (Антон/Антона/Антону/…), alias hits, no
    false-positive on substrings; identity matchers for en/es/fr/de.
  - `lang/index.test.ts` — convention-table wiring per language, empty table for unsupported.
  - `parser.test.ts` — dash-dialogue (tag before/after speech, interior-punctuation dashes that
    must NOT toggle, multi-sentence continuation, pronoun tags) and quote-pair paths (en/es/fr/de),
    incl. the German ASCII-closer pairing (#1598) and the mixed-closer invariant: `findQuoteRuns`
    groups closers by opener so a `„` run ends at the NEAREST closer of any glyph (`“`/`”`/`"`),
    keeping a mixed-glyph or stray-closer paragraph from over-merging narration into speech (#1601).
  - `windows.test.ts` — conversation-window grouping (narration-break threshold), alternation,
    pronoun resolution, the third-voice alternation-abort rule.
  - `aligner.test.ts` — glyph/whitespace drift, dash-variant/ellipsis normalization, duplicate-span
    tolerance, below-floor flag-only fallback.
  - `cross-examine.test.ts` — the full §5.3 matrix as table-driven cases, both hard invariants
    (continuation exemption; a tag never replaces a named cast member) as dedicated cases, derived-vs-model
    confidence replacement.
  - `escalation.test.ts` — selector windowing, acceptance rules, RECITATION-skip (empty-body
    detection, not exception-based), budget caps, tag-line-never-filled re-asserted
    independently inside escalation's own acceptance path.
- Vitest server, integration:
  - `server/src/routes/analysis.structure-engine.test.ts` (tasks 8/9b) — `attributeChapterStage2`
    wiring: engine-off byte-identical to `applyNarratorDefault`, knobs threaded correctly,
    escalation mode routing.
  - `server/src/routes/analysis.structure-fixture.test.ts` (task 12) — end-to-end against a new,
    Castwright-owned, dash-dialogue-convention Russian fixture (see below), 8 assertions covering
    tag-proven correction, the continuation exemption, pronoun resolution, two-hander alternation,
    a three-party alternation-abort case, and the exact `structureReport` bucket tally
    (`confirmed: 5, corrected: 7, flagged: 2, lumped: 0, alignedPct: 100`).
  - `server/src/routes/analysis.test.ts` — `aggregateStructureReports` (empty→undefined, sums,
    sentence-count-weighted `alignedPct`) and `analysisProvenance` persistence at both call sites
    (main whole-book route + chapter-subset retry route), including the subset route's **rewrite**
    semantics (fresh `at`, not append).
  - `server/src/routes/book-state.reparse.test.ts` — back-compat: a legacy `state.json` with no
    `analysisProvenance` still 200s with the field `undefined`; a populated block surfaces at the
    correct nested path (`res.body.state.analysisProvenance`).
- **New dash-dialogue Russian fixture** (spec §9 explicit requirement): the repo's existing
  `the-coalfall-commission.ru.md` is guillemet/quote-style with multi-turn paragraphs — it
  exercises the quote path, not the paragraph-leading dash-dialogue convention the acceptance book
  (_Ночной дозор_) actually uses. `server/src/__fixtures__/the-coalfall-commission.ru-dash.md` is
  a new, original ~41-paragraph Castwright-owned scene (Майрин/Тобиас + a one-scene walk-on,
  Геррик) purpose-built to exercise dash-dialogue tag-before/tag-after, the interior-dash
  disambiguation rule, the continuation exemption, pronoun resolution, two-party alternation, and
  a three-party alternation-abort — never copyrighted text in the repo.

### Manual acceptance walkthrough (on-box, owed post-merge)

Re-analyze _Ночной дозор_ (9 chapters, 14,065 sentences) on the **default pipeline** (structure
engine on, `analyzer.structure.escalation = 'local'`) via `cd server && npm run dev` +
`npm run dev`, real analyzer, no mocks.

**Baseline, measured 2026-07-06 (pre-engine):**

| Metric | Baseline (today) |
|---|---|
| Flagged sentences (`confidence < 0.75`) | 0 |
| Structurally unanchored speech turns (sentence-level pilot, spec §5.4) | ~1,900 (68% of 2,861+366 dash turns) |
| Dash-speech-on-narrator (hard-error class) | ~859 sentences |
| Tag/pronoun-anchorable turns (spec §5.4 pilot) | 32% (863 of 2,700 dash turns: 78 in-sentence name, 407 adjacent-fragment name, 433 pronoun→first-person, ~53 clean two-party parity) |
| Measured escalation windows on this book (spec §5.4) | 553 |

**Targets:**

1. **Legibility and engine health, replacing the original absolute `flagged
   ≤ ~500` bar** (re-specified 2026-08-11 via #2253; the original was unsound —
   it was absolute over chapters varying 3× in length, and a chapter could pass
   it by giving the engine LESS to see. Design of record:
   `docs/superpowers/specs/2026-08-11-dialogue-convention-invariant-design.md`).

   **1a — Review burden** (renamed from "Legibility" on 2026-08-12 via #2267).
   Share of a chapter's sentences with `confidence < 0.75` — the set the review
   UI actually highlights (`src/views/manuscript.tsx:415`, `:529`, `:1919`).
   **No bar, and no structural claim.** It reports how much of a chapter the
   review UI will light up, which is worth knowing on its own; it does *not*
   grade the source's legibility, and a high reading is not a reason to
   re-convert anything. Defined over confidence, not over a report bucket,
   because nothing in `src/` or `openapi.yaml` reads `structureReport` at all.

   **Why 1a lost its bar and its structural claim.** It carried `≤ 44%` and was
   meant to name paragraph-degraded chapters. Measured, it did the opposite in
   both directions, and the ≤44% bar is **withdrawn, not re-tuned**:

   - *False negatives.* The five paragraph-degraded Ночной дозор chapters read
     ch4 23.2%, ch5 42.9%, ch6 37.2%, ch7 26.7%, ch8 41.8% — **none exceeds
     44%**.
   - *False positives.* *Unlocked* (English) is structurally healthy — 1 victim
     in 1,430 quote-opening sentences, 0.07% (#2264) — yet **three** of its
     chapters breach 44%: ch72 54.9%, ch61 53.0%, ch69 45.2%.
   - *The calibration set was contaminated.* 44% came from "the worst
     structurally-intact chapter (ch2, 38.9%)", where "intact" meant only that
     ch1/2/3/9 had zero **dash-invariant victims** — a fact about victims,
     reused as a claim about structure. Direct measurement of the source text
     refutes it: **ch2 has 64 merged dialogue turns inside a single 8,604-char
     paragraph and ch1 has 87 inside a 10,651-char one.** Chapter 1 contains
     `- Не надо, - буркнул я. - То-то. Проснулся? - Да.` — a whole exchange
     collapsed into one narration paragraph. Degradation in this EPUB is a
     **continuum across all nine chapters**, not a ch4–8 property; ch3 is the
     only chapter that reads clean. The bar was calibrated from a degraded
     chapter, which is why it never fired.

   The structural question moves to **1c** below. Design of record:
   [`docs/superpowers/specs/2026-08-12-merged-turn-legibility-design.md`](../superpowers/specs/2026-08-12-merged-turn-legibility-design.md).

   **1b — Engine health.** Three readings, interpreted together, never alone:
   1. **Victim rate ≤ 4%** (1/30 = 3.3%, rounded up; n=30 hand-labelled sample,
      Task 1) — sentences opening with the language's dialogue marker that the
      engine demoted to `narrator` against the model, as a share of
      dialogue-marker-opening sentences. Stated as a rate with a named
      denominator so it cannot be passed by shrinking the numerator's
      population. Stated with its sample size because it is an estimate, not a
      measurement.
   2. **`unresolved` share** — the coverage disclosure that separates "few
      conflicts because attribution is confident" from "few conflicts because
      nothing was examined".
   3. **`alignedPct` and `flagOnly`** — because reading 1 and reading 2 land in
      *different counters* depending on the chapter. Above the alignment floor a
      rescued dialogue line is `dash-line-keep-flag`, bucket `flagged`. Below
      it, the whole chapter is `flag-only-floor`, bucket `unresolved` — the
      engine reached no verdict at all, so the conflict was never adjudicated.
      Same sentence, different counter. Reading `flagged` without `flagOnly`
      beside it will look like the conflict count collapsed when in fact the
      chapter was never examined.

   **1c — Legibility** (new 2026-08-12 via #2267; replaces 1a's structural
   role). **`maxMergedTurnsInParagraph < 10`** per chapter — the largest number
   of dialogue turns found inside any single paragraph. **Every** paragraph
   counts, including one that itself opens with a dialogue dash: under a
   maximum, skipping those hid real merges for free (#2275 C1). Reported by the
   analyzer at **`analysisProvenance.maxMergedTurnsInParagraph` — a sibling of
   `analysisProvenance.report`, not a field inside it** (#2275 C3), so a
   fully-cached re-run still carries it even though `report` is absent. Applies
   to **ru / es / fr only** — languages
   whose typography gives every dialogue turn its own paragraph, so a turn
   found *inside* another paragraph is conversion damage **by construction**,
   not a correlate of it. English has no such invariant to violate and is
   `undefined`, never `0`.

   Calibrated against four books that are **not** Ночной дозор, so no
   assumption about that EPUB's chapters enters the clean end:

   | source | max turns in one paragraph |
   |---|---|
   | El Encargo de Coalfall (es) | 0 |
   | La Commande de Coalfall (fr) | 0 |
   | Юный дрессировщик (ru, 208k chars, 15 chapters) | 1 |
   | Заказ Коалфолла (ru) | 2 |
   | **Ночной дозор — 8 of 9 chapters** | **58 – 133** |
   | Ночной дозор ch3 | 6 |

   The bar sits 5× above the worst clean reading and 5.8× below the lowest
   degraded chapter, inside an empirically empty interval. It is a **maximum,
   never a sum or a rate** — a rate was specified first and failed review,
   because merging moves character mass out of dialogue paragraphs and into
   narration ones, inflating a rate's numerator and denominator together and
   making it *lenient on exactly the books it targets*. A maximum works because
   false positives are sparse (a legitimate narration-then-quoted-speech
   paragraph yields 1–2) while a genuine merge is dense (dozens).

   **What a 1c breach means.** 1c grades the *manuscript's* legibility, not the
   engine's correctness — the two are separable and this criterion is
   deliberately the former. A breach says *re-convert this source*, not *the
   engine regressed*. It is a real failure with a specific remedy, and **never
   grounds for widening the threshold** — the clean end is calibrated from
   other books precisely so a degraded chapter cannot hide inside it.

   **Explicitly rejected: a "narrator delta ≈ 0" invariant.** Below the
   alignment floor `flagOnly` passes the model's id through verbatim on every
   sentence carrying a speech span, so the engine column equals the model column
   and the delta is 0 by construction — and turning `analyzer.structure.enabled`
   off gives 0 too. It reproduced the exact flaw it was written to close.

   This change ships for all three languages carrying a dash dialogue marker —
   ru, es, fr — per Global Constraints in
   `docs/superpowers/plans/2026-08-11-dialogue-convention-invariant.md`. All
   measurement above is Russian (the only language with a corpus in the
   workspace); es/fr ship on unit coverage plus the identical-convention
   argument, not on a measured replay.
2. The hard-error class (structure-says-speech attributed to narrator/unknown-bucket) drops to
   **near-zero** after correction + escalation, from the ~859-sentence baseline.
3. Named-character line counts rise / unknown-bucket (`unknown-male`/`unknown-female`) share
   falls, reversing the `foldMinorCast` under-count cascade described in spec §1.
4. Spot-check chapters 1 and 9 (the most hand-corrected in the original manual-fix session) —
   manual-fix rate per chapter should drop to triage-queue scale.
5. Wall-clock: expect roughly ~2–5 h added at the default `'local'` escalation setting
   (~550 windows × ~15–30 s local, per spec §6) — acceptable per the user's stated trade
   (analysis time vs. manual fixing time), and capped by the `maxWindowsPerBook`/
   `maxWindowsPerChapter` budgets. Acceptance never depends on `'cloud'` escalation — total
   RECITATION blockage on this famous in-copyright book degrades gracefully to `'local'`
   behaviour, not a design failure.

**Provenance check:** after the run, `state.json`'s `analysisProvenance.report` should show the
aggregated `{alignedPct, confirmed, corrected, flagged, escalated, escalationAccepted}` — this is
the before/after instrument for acceptance, replacing the "we could not determine which
analyzer/model produced this analysis" forensics gap this spec also closes.

### Acceptance RESULT — run 2026-08-06 · targets missed, root cause identified

Run by Claude Code on the dual-GPU box: full 9-chapter re-analysis, **15,069 sentences**,
`qwen36-cw-iq4-32k` via local Ollama, structure engine on, `escalation='local'`, no mock mode.
Provenance recorded `engine: local, model: qwen36-cw-iq4-32k:latest, structureEngineVersion: 1`.

| Target | Result | Verdict |
|---|---|---|
| 1. Flagged ≤ ~500 | **6,568** | ❌ missed |
| 2. Hard-error class near-zero | narrator holds 10,240 / 15,059 lines (68%) | ❌ not demonstrated |
| 3. Unknown-bucket share falls | roster folded 58 → 35; unknown bucket **3 entries / 61 lines (0.4%)** | ✅ met |
| 4. Chapter 1/9 spot-check | ch9 flagged **488** — under target | ✅ where the engine ran |
| 5. Wall-clock +2–5 h at `'local'` | escalation barely ran (22 windows vs ~553 expected) | n/a — see below |

**Why target 1 was missed — the aligner, not the engine.** Per-chapter
`[analysis:structure]` output:

| Chapter | aligned | outcome | flagged |
|---|---|---|---|
| 5 | 4% | below floor — escalation skipped | 1,732 |
| 6 | 2% | below floor — escalation skipped | 1,679 |
| 7 | 66% | below floor — escalation skipped | 1,447 |
| 8 | 73% | below floor — escalation skipped | 1,222 |
| 9 | **95%** | **engine ran** — confirmed 580, corrected 531, escalated 22, accepted 130 | **488** |

Only chapter 9 cleared the hardcoded **80% alignment floor** (`dialogue-structure/evidence.ts:40`);
everything else hit the §5.2 chapter-wide flag-only fallback exactly as designed. **Where alignment
succeeded, the engine met the target** (488 ≤ ~500). So the design is validated and
`locateSentenceOffsets` is the bottleneck — filed as
[#2187](https://github.com/dudarenok-maker/Castwright/issues/2187). Root-cause signal: short,
highly-repeated dialogue sentences bind to a later occurrence (ch7's `"- Да."` resolved to offset
69,710 instead of ~60,850, and the two sentences after it did not locate at all).

**Measurement caveat — the report covers chapters 5–9 only.** Chapters 1–4 were served from the
resume cache after two environmental restarts (an unrelated concurrent session's `stop-app` port
sweep, and a `tsx watch` restart), so they contributed nothing to the aggregate: book `flagged`,
`corrected` and `confirmed` sum *exactly* to the ch5–9 components, and `alignedPct` 47.4% is their
weighted average. Deliberately not re-run — the diagnostic is conclusive without the missing four,
and #2187 is the deliverable either way.

This discharged register row **C2 _as numbered before 2026-08-06_**. Note that "C2" was reused: a
*different* row now carries that ID (the flagged-count re-run described below). Register row IDs
were positional and contiguous at the time, so they renumbered as rows were discharged — the
register's own sync log records that reuse. (Under the pre-#2599 positional-ID rule; IDs are stable
and never reused from 2026-08-27.)

### #2187 RESOLVED — alignment fixed, every chapter now clears the floor

The aligner bottleneck above is fixed (anchor-first, two-pass, interval-bounded location in
`dialogue-structure/aligner.ts`). The mechanism was not a missed match but a **wrong** one: a miss
never moved the cursor, but `findMatch`'s unbounded `indexOf` fallback let a short, ultra-common
line bind thousands of characters downstream and drag the cursor with it, stranding the rest of the
chapter. Short needles are now resolved against the body *sliced* to the interval between their
bounding anchors, so they structurally cannot match outside it.

Re-measured **without a GPU** — the aligner is pure, so the 15,069 cached stage-2 sentences from
the 2026-08-06 run were replayed through the production EPUB parser and the production aligner:

| Chapter | aligned before | aligned after |
|---|---|---|
| 4 | 63.9% | 99.7% |
| 5 | 3.7% | **94.6%** |
| 6 | 1.7% | **92.7%** |
| 7 | 66.4% | **92.0%** |
| 8 | 73.5% | **95.7%** |
| 9 | 95.0% | 96.7% |
| **book (all 9 chapters)** | **67.7%** | **96.0%** |

The before-column reproduces the on-box report (4/2/66/73/95) to within rounding, which is what
makes the after-column trustworthy. **Every chapter now clears the 80% floor**, so the §5.2
chapter-wide flag-only fallback no longer fires and the engine's corrections actually apply.

Chapter 4 is new information: it was never in the provenance report (it came from the resume cache,
per the caveat above) and was also below the floor at 63.9%.

**Two denominators — do not compare these figures directly.** The `book` row above is a
sentence-weighted mean over **all 9 chapters**, because the replay had every chapter's cached
sentences available. The on-box `alignedPct` of **47.4%** recorded earlier in this document is a
mean over **chapters 5–9 only**, since chapters 1–4 never reached the provenance report. Chapters
1–3 aligned well both before and after (98.0/97.8/99.1% → 98.0/97.8/99.1%), which is why the
all-chapter pre-fix mean (67.7%) sits well above the ch5–9 one (47.4%). Neither number is wrong;
they answer different questions.

**Reproducing this measurement.** The probe is not committed (it is a throwaway, in the spirit of
the §5.4 appendix): parse `…/Ночной дозор/manuscript.epub` with the production `parseManuscript`,
read the cached stage-2 sentences from `<library>/.analysis-cache/mns_oyK7Po6BiT.json` (`chapters` keyed
`"1"`–`"9"`, each an array of `{text, characterId, …}`), and for each chapter call
`parseChapterStructure(body, buildNameIndex(roster, conventionsFor('ru')))` then
`alignSentences(sentences, paras, body)` and read `alignedPct`. Run it once on the branch and once
with `aligner.ts` reverted to `main` to get both columns.

**Target 1 (now the 1a legibility / 1b engine-health criteria, re-specified 2026-08-11 via
#2253 — see "Targets" above) is not yet re-measured end to end** — that needs a real
re-analysis, because `flagged`/`unresolved`/`confidence` are outputs of the cross-examiner running
over the *model's* stage-2 output, not of alignment alone. What is now established is that the
precondition it was blocked on is satisfied on every chapter. Chapter 9 already showed the engine
hits the old absolute bar once alignment is good (488 ≤ ~500) — retained here as history; the
absolute bar itself is no longer the criterion.

## Appendix — §5.4 probe methodology (reproduce for acceptance re-runs)

The spec's §5.4 measurement ("what this does to the triage queue") was a sentence-level pilot run
against the real 2026-07-06 _Ночной дозор_ stage-2 output (14,065 sentences), reproduced here so
acceptance can re-run an equivalent probe against a fresh analysis and compare:

**Method:**

1. Load the analyzed book's per-chapter sentence output (raw stage-2 JSON, pre-fold).
2. For each chapter, walk paragraphs of `chapter.body` and classify each as dash-dialogue-open
   (starts with `—`/`–`/`-`) or narration.
3. Within each dash-dialogue paragraph, split on the interior dash toggle rule (comma/punctuation
   + lowercase word before an interior dash = tag boundary) to get `speech` vs `tag` sub-spans —
   count each `speech` sub-span as one **dash turn**. Separately count **dash tag-fragments**
   (the `tag` sub-spans) for reference (measured: 2,861 dash turns, 366 tag-fragments).
4. For each dash turn, attempt anchoring in this priority order and tally which rung resolved it:
   a. **in-sentence name** — the turn's own tag clause contains a roster name/alias match via the
      stem matcher (measured: 78).
   b. **adjacent-fragment name** — the immediately adjacent tag fragment (not the turn's own
      clause) contains a name match (measured: 407).
   c. **pronoun → first-person** — a first-person pronoun (`я`) tag resolves to the book's
      established first-person narrator-voice character, when the roster has exactly one
      (measured: 433 — the _Night Watch_ `я`→Антон case).
   d. **clean two-party parity** — the turn sits in a strict two-participant alternating run with
      no ambiguity (measured: ~53).
   Sum of a–d = **863 anchored (32%)**; everything else = **~1,900 unanchored (68%)**.
5. Report the anchored/unanchored split and the per-rung breakdown as the pilot's headline numbers.

**Reproducing for a fresh acceptance run:** after re-analyzing with the real engine (not the
pilot script), the equivalent instrument is the persisted `analysisProvenance.report` fields
(`confirmed`+`corrected` ≈ the pilot's "anchored" set at the *paragraph/window* granularity the
real parser uses, which the spec explicitly expects to beat the sentence-level pilot's floor —
see spec §5.4's closing note: "the paragraph-aware parser should beat the sentence-level pilot
... but the design must not depend on that improvement — it depends only on the measured floor").
Compare `report.flagged` against the ≤ ~500 target directly; there is no need to re-run the raw
pilot script itself once the real engine's run-report is available, but the pilot's per-rung
categories above remain the reference vocabulary for describing WHY a given sentence is still
flagged (unanchored vs. contested-alternation vs. lumped, etc.) during the chapter 1/9 spot-check.

## Out of scope

- No persistence or results-UI work — owned by the concurrent script-review-persistence spec.
- No frontend changes — the low-confidence UI, thresholds, and navigation stay as-is.
- No new cast-dedup logic (roster id canonicalization shipped separately, PR #962).
- No full multi-party dialogue disambiguation — an unanchored sentence is flagged, not guessed
  harder.
- No per-model prompt tuning — the June 2026 lesson (plan 221) is that verdicts tuned on one
  model don't transfer; the engine is deterministic code by design.
- No new analyzer model requirements — cloud escalation (`'cloud'`) is optional, off unless
  explicitly configured, and uses the already-configured Gemini-API Gemma model.

## Ship notes

**On-box acceptance discharged 2026-08-06** — full results, per-chapter alignment table and the
measurement caveat are in "Acceptance RESULT — run 2026-08-06" above. Headline: the deterministic
engine is validated (chapter 9, aligned 95%, landed flagged **488** against the ≤~500 target), but
book-level flagged is **6,568** because chapters 5–8 fell below the 80% alignment floor and degraded
to flag-only. Follow-up filed as
[#2187](https://github.com/dudarenok-maker/Castwright/issues/2187).

**#2187 landed** — see "#2187 RESOLVED" above. Alignment on the same corpus goes 67.7% → 96.0%
book-level, and every chapter clears the 80% floor, so the flag-only fallback no longer fires.
The plan stays `active` for one more step: target 1 (flagged ≤ ~500/chapter) is a property of the
cross-examiner over a real stage-2 run, so it needs one re-analysis to confirm end to end. That is
tracked as an on-box register row rather than holding this plan open indefinitely.

(Still to fill when status flips to `stable` — commit SHA and any behaviour delta vs. this plan.)
