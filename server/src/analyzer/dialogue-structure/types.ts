export type EvidenceSource = 'tag-name' | 'tag-pronoun' | 'alternation' | 'unanchored';

export interface SpanEvidence {
  kind: 'speech' | 'tag' | 'narration';
  /** absolute offsets into the chapter body */
  start: number;
  end: number;
  /** set on speech spans only. `strength: 'weak'` marks a low-confidence
      tag-name (a beat-only quote-gap reclassification) that Wave 3 lets the
      model contest and gives no fill; absence = strong. Neither replaces a cast
      member the model named (#6492). */
  speaker?: { characterId: string; source: EvidenceSource; strength?: 'weak' };
  windowId?: number;
  turnIndex?: number;
  /** #6321 — on a line whose straight single quotation is not read. */
  maybeSpeech?: true;
  /** #6493 — set on a tag span found inside a line: it names no speaker. */
  noAnchor?: true;
  /** #6493 — set on a speech span that goes on from the one before a tag inside its line. */
  sameTurn?: true;
}

export interface ParagraphEvidence {
  start: number;
  end: number;
  kind: 'dialogue' | 'narration';
  spans: SpanEvidence[];
}

export interface LanguageConventions {
  language: string;
  /** paragraph-start markers that open a dialogue paragraph (null = quote-only language) */
  dialogueOpen: RegExp | null;
  /** ordered open/close quote pairs for embedded speech */
  quotePairs: Array<[string, string]>;
  /** Conventions this language TOLERATES but does not typeset dialogue in.
      Primary-pair runs are found first; these fill the gaps BETWEEN them, and a
      secondary run whose interior contains a primary opener is declined — it
      straddled into a primary turn rather than sitting beside it. Empty for
      every language today; #2286's added pairs land here, not in `quotePairs`.
      NOTE `isSpokenLine` (analyzer/narrator-default.ts) reads BOTH lists with
      no tier — it computes no run boundary, so it cannot straddle, and a tier
      there would hide these pairs from the narrator-default demotion entirely.
      See docs/superpowers/specs/2026-08-13-gap-seeded-straddle-design.md. */
  secondaryQuotePairs: Array<[string, string]>;
  /** lowercase stems: a tag clause must contain one to count as a tag */
  speechVerbStems: string[];
  /** action-beat stems that also anchor a speaker ("— Да, — кивнул Антон") */
  beatVerbStems: string[];
  /** #6681, Chinese: words that hold a verb character but are not speech (知道 is not
      道). They are taken out of a text before it is searched for a verb. */
  nonSpeechWords?: string[];
  /** #6720, Chinese: a storyteller's words that open a new matter (`却说`) and hold a verb
      character. Taken out only where one opens a text or sentence, a cast name (with or
      without a surname), a day or the reader follows, and the text ends in no colon:
      `话说出口` keeps its verb. */
  storyOpeners?: string[];
  /** #6720, Chinese: the days and times such an opener may stand before. */
  storyTimeWords?: string[];
  /** #6720, Chinese: surnames that may stand between such an opener and a cast name. */
  storySurnames?: string[];
  /** #6681, German: the verb stems added for the start-of-word rule. A verb
      only these match takes the first name of its sentence, not the nearest. */
  firstNameVerbStems?: string[];
  nameStemmer: (lowerToken: string) => string;
  minStemLength: number;
  pronouns: { firstPerson: RegExp | null; male: RegExp | null; female: RegExp | null };
  /** English-only opt-in: post-verb names preceded by one of these are the
      ADDRESSEE, not the speaker (`he said to Valkyrie`). PRESENCE of this field
      opts the language into subject-position tag resolution (findSubjectName);
      absence → legacy first-match (findRosterName), byte-identical. Closed set —
      never include `from`/`of` (they precede real inverted subjects). */
  addresseePrepositions?: string[];
  /** Coordinating conjunctions introducing a bystander clause after the verb
      (`a voice said and Valkyrie turned`). */
  tagClauseConjunctions?: string[];
  /** #6679: a subject pronoun between a name and the speech verb is the speaker
      (`When the Rabbit came near her, she said`), so findSubjectName does not
      take the name. Opt-in per language, not tied to `pronouns`: German loses
      more right names than wrong ones (the pronoun mostly refers to that very
      name), so only English sets it. */
  pronounBeforeVerbIsSubject?: boolean;
  /** #6718: words that open a subordinate clause, lowercase. In `When he asked, Alice
      said` the pronoun rule above leaves the line to the name. */
  subordinators?: string[];
  /** #6713: words that open a phrase whose name is not the subject (`turning to Alice`,
      `sah Tom an`). PRESENCE switches on `subjectBehind` in `name-matcher.ts`. */
  phrasePrepositions?: string[];
  /** #6713: relative pronouns. In `looked at Ben, who said` the name in the phrase speaks. */
  relativePronouns?: string[];
  /** #6713, German: the verbs of `Anna sah Tom an und sagte`, the one shape in which German
      takes a name other than the nearest (`lookerBehind` in `name-matcher.ts`). */
  lookerVerbs?: string[];
  /** #6491, Chinese: words whose following name is the person ADDRESSED (`A对B道：`).
      PRESENCE switches on the colon-tag rule of `anchorSpansFromTags`, for a language
      that names the speaker before the speech.
      Not `addresseePrepositions`: findSubjectName needs spaces between words. */
  colonAddresseeMarkers?: string[];
  /** #6720, Chinese: words that may stand between such a marker and the name (`问左右宫人`:
      the palace people are asked, not speaking). */
  addresseeFillers?: string[];
  /** #6720, Chinese: a quoted piece this long or shorter, set inside a sentence that has no
      speech or beat verb and shows a sign of a term (`看着「报仇」两个字`, `「芦洲」号`), is a
      term, not speech. */
  quotedTermMaxChars?: number;
  /** Words whose trailing period does not end a sentence (`Mr`, `Dr`), without
      the period, case-sensitive. Read by `splitUnitSentences` (#2366), `wrapped-lines.ts`
      and `findSubjectName` (#6718). */
  abbreviations?: string[];
  /** #6701: articles, lowercase. One is no name stem when it stands with other words of
      a name (`The Keeper`, `Der Müller`), or any tag saying "the man" would find them. */
  articles?: string[];
  /** #6720: possessives and demonstratives, lowercase. One that OPENS a name of two or
      more words is no name stem (`His Valet`), or every "his" beside a verb would name it. */
  determiners?: string[];
  /** #6717: titles, lowercase. A title followed by a surname that is not the holder's
      names somebody else (`said Captain Hall` with `Captain Dale` in the cast). */
  titles?: string[];
}

export type DecisionBucket = 'confirmed' | 'corrected' | 'flagged' | 'unresolved' | 'lumped';

export interface EngineReport {
  language: string | null;
  alignedPct: number;
  confirmed: number;
  corrected: number;
  /** #2253 — a genuine CONFLICT: the model contradicts structural evidence
      (pronoun / weak tag / alternation), or the language's dialogue convention
      contradicts the structure. Was 99.9% diluted by `unresolved` below, which
      is why it could not carry an acceptance bar. */
  flagged: number;
  /** #2253 — NO VERDICT: aligned but with no evidence either way (unanchored
      speech), never aligned at all, or a chapter below the alignment floor
      where correction was disabled wholesale. `flagged + unresolved` equals
      the pre-#2253 `flagged`. */
  unresolved: number;
  lumped: number;
  escalated: number;
  escalationAccepted: number;
  /** true when alignment fell below the floor and correction was disabled */
  flagOnly: boolean;
}
