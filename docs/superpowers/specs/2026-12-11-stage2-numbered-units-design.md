# Stage 2 on server-numbered units (#2366, revises plan 298)

> **The shape changed on 2026-12-24** after the first on-box run failed: the reply now carries the unit number. See [plan 298](../../features/archive/298-stage2-compact-output.md), "Revision 2026-12-24", which wins where this design differs.

Date: 2026-12-11. Status: design, awaiting owner approval. Revised the same day after an
adversarial review of plan 298 and an offline calibration of the shift check
(`C:\Claude\2366-replay-data\shiftcal\shiftcal-report.md`): the shift check, the shadow
shift measure, the glyph rule, the language gate and the go bars below are the revised
ones. The owner then chose the one-word drift echo (2026-12-11, "Owner decisions" below).
Issue: [#2366](https://github.com/dudarenok-maker/Castwright/issues/2366). Revises
[plan 298](../../features/archive/298-stage2-compact-output.md), whose shape (B-trim) failed
its real-book replay gate.

## Intent

Stage 2 (sentence attribution) makes the model copy every sentence of the chapter
back out, then say who speaks it. On a local model that copy is the largest
wall-clock cost of an analysis run: about 13,720 output tokens on the measured
call. The aim is unchanged from plan 298: stop paying for that copy, without
voicing any sentence with the wrong speaker.

Plan 298 tried to keep the model in charge of segmentation and send back only the
first few words of each sentence (B-trim). On 121 saved real replies, 52% would
have been rejected. The best matcher that stays safe still rejected 30%. Most
rejects came from the model *copying text*: it moved, merged, paraphrased or
dropped text. No matcher fixes a copy that is wrong.

So this design removes the copy. The server splits the chapter into numbered
units and the model answers "unit 12 is Valkyrie". Nothing has to be found again
in the body, and a missing answer can be detected.

## Owner decisions

- **2026-12-11: option 1.** Use numbered units where the language has a
  quote-rules table (`server/src/analyzer/dialogue-structure/lang/index.ts`). Use
  today's full-text shape everywhere else. Recorded on #2366 when this doc is
  approved.
- **Plan 298 decisions 2 to 6 carry over unchanged**, as recorded on #2366
  (2026-12-04):
  - (2) The compact path voices every word of the chapter body.
  - (3) A forked attribution prompt skips compact for the run.
  - (4) The default stays `full` until the on-box rows pass. A separate PR then
    flips it.
  - (5) `confidence` is sent only when it is below 0.75. When it is absent it
    means 0.9.
  - (6) Parser tags are dropped from the stored text and mapped to `emotion` by
    `server/src/handoff/emotion-from-tags.ts`.
- **Decision 1 of plan 298 (B-trim) is replaced** by this design.
- **2026-12-11: the drift echo (option B).** Each unit entry echoes the unit's
  first word, so a shifted reply is caught on every unit, not only where tag
  evidence exists (rule U5 below). Chosen over option A, which accepted the
  evidence check's blind spot and relied on the shadow bar alone.

### My calls (the owner may overrule any of them)

- **Russian waits.** Russian stays on full text until two things are done: its
  mid-paragraph dash turns are fixed in the parser, and a larger Russian check
  passes.
  - Why: the only Russian data is one book, 12 calls. On it, 2.8% of units held
    two speakers and 1.0% of words would be mis-voiced. The parser caught only
    40% of Russian quote/tag seams.
- **Only English is switched on at first.** es, fr, de, zh and ja have tables
  but no measurement. The code supports every table language. The list of
  languages that may use units is a constant in code, `UNIT_LANGUAGES = ['en']`.
  Each other language joins by a later PR that cites its own check.
  - Why: the evidence covers English only. A table existing does not show its
    splitter is good enough. zh and ja also need a different sentence splitter.
- **There is no per-language knob.** The constant above is the only gate besides
  the existing output-shape knob. That keeps the settings surface at one row,
  as plan 298 had.

## Goals

- **Output tokens:** cut stage-2 output tokens by about three quarters on
  English chapters. Positional tuples with the echo measured 0.20 to 0.24 of a
  minified full-text reply across three tokenizers (0.25 to 0.29 with 5%
  fallbacks), so about 0.22 remains; the `{id, w, who}` object shape measured
  0.445 and was dropped (2026-12-11). The bar stays 0.40.
- **Voicing safety:** a reply is used whole or not at all. Any doubt falls back
  to today's full-text call for that span, so a reply the checks catch costs
  time, never a wrong voice. Two residuals are not caught: a shift in which every
  unit of the run starts with the same word as its neighbour, and a unit holding
  two speakers that the model does not split (plan 298, "Limits").
- **Fallback rate:** reject well under the 5% fallback bar on English. The
  copy-failure classes that sank B-trim cannot occur, because nothing is copied.

## Non-goals

- Russian and the five unmeasured table languages (see "My calls").
- Languages with no table. They keep full text. Without a table every quote/tag
  seam becomes a mis-voicing: 7.4% of units, 2.1% of words in the measurement.
- Changing stage 1, the chunk budget, the coverage guard or the structure
  engine's corrections.
- Changing any existing book. Nothing stored changes shape.
- Flipping the default. That is the separate PR in plan 298's rollout.

## Anti-goals (a failure even if it "works")

- More words voiced by the wrong speaker than today's full-text run of the same
  chapter. Each shadow call makes a second full-text call as a same-run control,
  and the units reply is judged against it.
- Any part of a reply used when the reply failed a check.
- A silent shift: the model writes unit k+1's speaker under unit k, and the run
  accepts it. The echo (U5) catches it on every unit except where neighbouring
  units start with the same word; the shadow measure must still show no shifted
  accepted reply before the default flips.

## Approaches considered

| | Shape | Output vs today | Trade-off | Verdict |
|---|---|---|---|---|
| **D (chosen)** | The server pre-splits into numbered units. The model returns one positional tuple `[w, who]` per unit, in order, no id (`w`, the unit's first word, added by the 2026-12-11 echo decision), plus optional extras with a split for a unit that holds two speakers. | ~22% of tokens (tuples, minified) | Removes every copy failure. Relies on the server's splitter. That splitter agrees with 99.2% of the model's boundaries and puts two speakers in one unit 0.47% of the time (English: 0.1–0.2%). | Chosen for table languages |
| B-trim + safe matcher | Keep plan 298's anchors, with the calibrated safe matcher stack. | ~41% | Still rejects ~30% of calls, which then cost a compact call plus a full call. The floor for any matcher is ~10%. | Rejected: NO-GO even at best |
| F (anchored runs) | The model returns one entry per paragraph, plus one per speaker change. | ~25% | 91% of calls still need text anchors at exactly the seams where B-trim failed. | Rejected |
| E (ranges) | Like D, but `{from, to, who}`. | ~10–15% | One off-by-one `to` shifts every later boundary, and the check for it is weaker than D's. | Rejected: the saving over D is small and the failure is silent |
| D everywhere | D, including languages with no table. | ~25% | 7.4% of units mixed. | Rejected |

## Design

### Units

A **unit** is the smallest piece the model attributes. The server builds the
units for each stage-2 call (one chapter, or one chunk of a chunked chapter)
from that call's body text, in three steps.

1. **Structure spans.** `parseChapterStructure(body, buildNameIndex(roster,
   conventions))` (`server/src/analyzer/dialogue-structure/parser.ts:99`), with
   its defaults. This splits each paragraph into speech, tag and narration spans
   at the quote seams.
   - So `“Leave it,” said Oduvan.` becomes two units.
   - The measurement found this catches 98% of English quote/tag seams.
2. **Sentence split within each span.** Use a new `splitUnitSentences(text,
   lang)`.
   - It uses the regex `/(?<=[.!?]["')\]]?)\s+/`, today written inline at
     `stage2-chunk.ts:198`. Extract it to a shared constant that both functions
     use. Do not widen it: this exact regex is the "asis" variant that measured
     best. The "wide" variant, which adds curly quotes and `…` as closers,
     over-split on ellipses.
   - It does **not** split after a known abbreviation or a single-capital
     initial. This fixes the 72 measured defects (`Mr. ‖ Fedgewick`,
     `Seamus T. ‖ Steepe`).
   - The abbreviation list lives with each language table, as a new optional
     `abbreviations` field on `LanguageConventions`.
3. **Units keep their raw offsets into the body.** The stored sentence text is
   the body slice with tags cut out. That is the same cut
   `rehydrateCompactStage2` uses, so tags map to `emotion` per decision 6.

**Glyphs the parser leaves uncovered.** The parser leaves quote glyphs and the
leading dash outside every span (`parser.ts:81-89`). Where they go is decided by
position, because a straight `"` is both an opening and a closing mark:

- A word-free piece inside a span joins the nearest unit of its own span.
- A span that yields no unit is treated, with the glyphs touching it, as one
  word-free piece.
- A glyph touching a speech span's start joins that span's first unit; one
  touching its end joins its last unit. Direct adjacency beats adjacency across
  whitespace or other glyphs, so `"A." "B."` gives `"A."` and `"B."`.
- Any other word-free piece joins the previous unit in its paragraph, else the
  next one, so `"..." He shrugged.` is one unit.
- A paragraph that holds no word character (an empty `""`, a dash-only line,
  `* * *`, the closing `---` of the Coalfall fixture) yields no unit.

This keeps `“Leave it,”` whole, which is plan 298's invariant 6, and matches
its boundary rule. Whitespace between units belongs to no unit.

**With that rule, every non-whitespace character of a paragraph that holds a
word character belongs to exactly one unit, and every unit holds a word.** Headings and other short lines are
units like any other. This is decision 2, voicing every word, carried over. The
model normally gives them to the narrator.

The roster used for `buildNameIndex` is the call's roster: the deduped
`stage1.characters` the prompt is built from (`analysis.ts:3744-3750`). That
way the evidence ids line up with the `who` ids the model returns. A unit inherits the parser's tag-name speaker evidence.
The drift check below uses it. The prompt does not show it.

**Preceding context is not numbered.** The read-only preamble a chunked call
carries (`tailParagraphs`, `stage2-chunk.ts:238`) is shown as today and gets no
line numbers.

### The prompt

There is a new disk-only skill file, as plan 298 task 3 planned for B-trim:
`skills/audiobook-sentence-attribution-units.md`, skill name
`per_chapter_stage2_units`. It is not a forkable prompt knob. It is the current
skill with "What to produce", the output rules and the tag rule rewritten for
units.

- **Kept word for word:** "Attribution heuristics", "Splitting dialogue from
  narrative tags" and "Emotion delivery" except its last bullet, the tag rule,
  which is rewritten for units. A drift-guard test pins this, as in plan 298.
- The prompt's lead instruction ("For every sentence in the … below") and the
  system wrapper's `chapterId` field-name example are replaced in the units
  variant; the full-text prompt is unchanged.
  - The splitting section still matters. It is how the model decides when a
    unit needs a split.

The chapter text is shown as numbered lines, one unit per line, with a blank
line between paragraphs:

```
1: CHAPTER ONE

2: “Leave it,”
3: said Oduvan.
4: The kettle had already boiled [emphatic] twice.
```

- The number is followed by a colon, not wrapped in brackets, so it never looks
  like a parser tag such as `[emphatic]`.
- Tags stay in the unit text. The model reads them for emotion, as it does
  today.

Measured input cost: about +400–500 prompt tokens per call for about 126 line numbers.

### Wire shape

Positional tuples with no id, emitted on one line, minified (the skill says
so; a pretty-printed reply costs about twice the tokens):

```json
{"u":[["CHAPTER","narrator"],["Leave","oduvan",{"e":"angry"}],["said","narrator"],["The","narrator",{"c":0.6,"split":{"start":"twice","who":"valkyrie"}}]]}
```

| Position | Meaning |
|---|---|
| entry | One per unit, in unit order. The position is the key. |
| `[0]` `w` | Required. The unit's first word token (`WORD_TOKEN_RE`, tags cut, leading punctuation skipped); never empty, since every unit holds a word. The drift echo. A split has no echo: its `start` already ties it to its unit. |
| `[1]` `who` | Required. A roster id or `narrator`, as `characterId` is today. A string, not a roster number: a wrong digit would silently name another speaker and the echo cannot see it. |
| `[2]` extras | Optional object, present only when needed: `e` (emotion), `c` (confidence, only below 0.75, decision 5), `split` (`{ start, who, e?, c? }`, the escape hatch for a unit holding two speakers; `start` is the first words of the second part, copied from **inside that unit only**). At most one split per unit. |

`stage2UnitsSchema` (strict tuples, the validation schema) sits beside
`stage2CompactSchema` in `server/src/handoff/schemas.ts`. There is no `.min()`,
for the same Gemini reason that schema gives. The grammar sent to the engines is
a looser `stage2UnitsGrammarSchema` (each entry an array of 2 or 3 items, each
item a string or the extras object): the runner converts grammars to draft-07,
where a tuple becomes array-form `items` plus `additionalItems`, which the
Gemini adapter cannot carry whole. Positional validation is the server's.

### Rebuild rules (pure, new module `server/src/analyzer/stage2-units.ts`)

A reply is accepted whole or rejected whole (plan 298 invariant 3). It is
rejected when any of these fail.

| Rule | Check | Reject reason |
|---|---|---|
| U1 | Exactly N entries, each well-formed (enforced by the validation schema). The length alone cannot see a dropped entry balanced by an extra one elsewhere; the entries between hold their neighbours' answers, which U5 catches. | `length-mismatch` |
| U2 | `who` is non-empty. A speaker id that is not on the roster is **not** rejected here. It goes on as `characterId` and is demoted to `narrator` downstream by `reconcileSentenceCharacterIds` (`server/src/routes/analysis.ts:2902`), exactly as a full-text reply's unknown id is today. | `empty-speaker` |
| U3 | A `split.start` is found inside its own unit's text, in exactly one place, and not at the unit's first word. Matching is on word tokens (`WORD_TOKEN_RE`, `stage2-compact.ts`), so it ignores punctuation, quotes, spacing and tags. There is no fuzzy match and no ambiguity ranking: the search space is one unit, so a plain uniqueness check is enough. The prompt asks for the first three words of the second part. The split cuts that unit into two sentences. | `split-not-found` / `split-ambiguous` |
| U5 | The drift echo (next section): no 2 consecutive units whose echo matches a neighbour instead of their own unit, and no more than `max(1, floor(0.05 × N))` of the N units whose echo is neighbour or stray, counted together. Checked before U4. | `shifted` / `echo-mismatch` |
| U4 | The evidence shift check (next section) does not fire. A second, independent check. | `shifted` |

There is no V2/V4/V5/V6-style rule. Those all existed to find copied text in the
body, and nothing is copied here. A truncated reply fails U1 (too few entries).

### The shift checks (U5 echo, U4 evidence)

D's one new silent risk is the model answering unit k+1 in entry k for a run of
units. The count would be right, but every speaker in that run would be off by
one. The parser already holds independent evidence: speech spans whose speaker
came from a dialogue tag naming a character (`source: 'tag-name'`, strong, not
`weak`).

The first version of this check counted agreement over the whole call. Offline
calibration on 109 English calls showed it caught 0% of 10-unit shift runs: a
local run is outvoted by the rest of the chapter. It is replaced by a run rule,
**EV-RUN** (run length 2, offsets ±1). Ids are compared trimmed, NFKC and
case-folded, so case drift cannot switch the check off. Separately for d = +1
and d = −1:

1. Walk the units carrying strong tag-name evidence, in body order.
2. Skip a unit where the as-is reading and the offset-d reading are equally
   right or equally wrong; it neither extends nor breaks the run.
3. A unit where as-is is wrong and offset-d is right extends the run; one
   where as-is is right resets it.
4. Reject as `shifted` when the run reaches 2.

Calibrated: 0 of 109 clean calls rejected, at most 0.9% under 10% added noise;
it catches 24% of 10-unit runs, 45% of 20, 57% of 30 and 84% of whole-call
shifts.

**EV-RUN's blind spot, and the echo that covers it.** On its own, EV-RUN
cannot see a run that changes fewer than two strong evidence units: 49% of
10-unit runs change none, and 18 of 109 calls have fewer than two evidence units
at all. The owner therefore chose the drift echo (2026-12-11), **U5**:

- each unit entry carries `w`, the unit's first word token;
- echo and unit are normalised the same way: tags cut, the first word token,
  case-folded, `’` read as `'`; exact otherwise (so `"Leave` and `[excited] Run`
  echo as `leave` and `run`);
- it is **own** if it matches its own unit, **neighbour** if it matches unit
  k−1 or k+1 instead, **stray** if it matches neither; one matching both its own
  unit and a neighbour counts as own;
- reject `shifted` when 2 consecutive units are neighbour; reject
  `echo-mismatch` when more than `max(1, floor(0.05 × N))` of the call's N units
  are neighbour or stray, counted together (a tightening the coordinator
  settled on 2026-12-11: scattered neighbour echoes are what a shift over
  same-word units looks like). A few isolated typos up to that line are
  accepted.

EV-RUN stays as a second check: it costs nothing and is already calibrated. The
echo's own blind spot is a shift in which every unit of the run starts with the
same word as its neighbour (consecutive lines all starting "He"); EV-RUN still
catches some of those. Short shifted runs pass the echo more often: 10.4% of
2-unit and 6.0% of 3-unit runs offline.

After acceptance, the existing structure engine runs unchanged on the rebuilt
sentences. It aligns (trivially, since the sentence texts are body slices),
cross-examines, corrects and flags. So any single-unit disagreement with tag
evidence is still corrected or flagged exactly as today.

### Language gate

The units path applies to a call only when all of these hold:

1. the output-shape knob is `compact` (or `shadow`);
2. `conventionsFor(stageCall.language)` returns a table;
3. that language's base code is in `UNIT_LANGUAGES` (start: `['en']`);
4. the structure engine (`analyzer.structure.enabled`) is on. With it off, the
   narrator default (`server/src/analyzer/narrator-default.ts:94`) demotes
   every sentence that does not open as spoken, which includes the interior
   sentences of a multi-sentence quote that units always cut apart;
5. the attribution prompt is not forked (decision 3, the run latch from plan
   298).

Otherwise the call is today's full-text call, byte-identical. The skip is
logged once per run with its reason.

### The seam, fallback, knob, shadow

These carry over from plan 298, with "compact rebuild" replaced by "units
rebuild":

- Optional `Analyzer.runStage2ChapterUnits` (renamed from
  `runStage2ChapterCompact`).
- The handoff key `c2-ch{n}[-c{seq}]`.
- Per-call fallback to full text on any reject, or on
  `AnalyzerInvalidOutputError`. Truncation still goes to the chunker's re-split.
- The knob `analyzer.stage2.outputShape` = `full | shadow | compact`, default
  `full`.
- The streamed sentence counter counts tuples on a units reply only (it
  detects the shape and counts each `[` opening at nesting depth 2 inside
  `"u"`, outside strings); a full-text reply's count is unchanged.
- `StageCall.onUsage` output-token reporting; the Ollama transport, which
  reports no usage today, gains it.
- Shadow mode, with one record per call. Each shadow call makes three calls:
  the units call, the full-text call whose result is used (fullA), and a second
  full-text call for the same span and prompt (fullB, key `f2-ch{n}[-c{seq}]`,
  selected by a `StageCall.stage2Control` flag), the same-run control. Only fullA's errors propagate.

Speaker agreement is measured per character, by one shared comparison used for
units-vs-fullA and fullB-vs-fullA alike. It locates sentences on a tag-cut copy
of the body, with tags also cut from each sentence's text (an exact search on
the tagged body misses every tagged sentence), and its denominator is the
characters located on both sides. Both pools of the speaker bar use the same
records: a record whose fullB threw, or with more than 10% of characters
unlocated, is left out of both and counted.

The shadow record keeps plan 298's fields where they still apply:

- verdict and reject reason;
- runner retry;
- the unit count;
- per-character speaker agreement of units with fullA, and of fullB with fullA;
- output tokens for every call, with transport kind, model and reasoning level;
- start/end times.

It drops "words newly spoken" for rejected replies. There is no lenient rebuild
any more, because a rejected units reply has no copied text to measure.

It adds:

- **an independent shift measure, SH-RUN**, computed against the full-text
  reply and not against U4's evidence. Map the full-text speakers onto the
  units, then run the EV-RUN walk over **all** units, run length 3, offsets ±1.
  Recorded with the longest run and its position. Calibrated offline: 89% of
  10-unit runs flagged, false flags 1.4% at 10% noise. The rollout's "zero
  shifted" bar reads this measure, so it is not circular with U4. The walk
  reports every run of at least the run length, not only the longest. A run is
  classed `shift` when one of its run-extending units is not speech or has a
  neighbour echo, else `speech-only`; every `shift` run gates. The same walk with
  fullB as the reply measures SH-RUN's false-flag rate;
- emotion agreement, and the count of emotions the server stamped from a tag
  because the reply gave none;
- the number of splits used;
- the number of units whose speaker the full-text reply splits in two (the
  measured mixing rate, now on live replies);
- U4's longest run, so the run length can be recalibrated.
- the counts of own, neighbour and stray echoes (U5).

### What happens to PR A's code

`rehydrateCompactStage2` and the replay CLI stay as they are: they measure B-trim
offline, and no product path uses them. The units rebuild reuses the tag cut
(`cutTags`), `WORD_TOKEN_RE` and `extractInlineEmotion`. It exports whatever it
needs from `stage2-compact.ts`, which is a mechanical change.

The calibrated matcher stack (rank ambiguity, fuzzy, reorder tolerance) exists
only as an uncommitted prototype (`calibration-prototype.patch`, kept outside
the repo). It is **not** ported. Under units, the only text matching left is
the split anchor inside one unit, and a uniqueness check covers that (U3).

*Deviation from the owner's earlier "fold in the safe matcher improvements":*
those improvements only paid off for B-trim, which this design retires from the
product path.

## Rollout

1. **PR B (revised):** the units path with the echo, the language gate, the
   knob, shadow mode with its same-run control, the abbreviation and initial
   fix, the duplicated-block refrain fix, Ollama usage reporting and the
   aggregation script. Default `full`.
2. **On-box, English only:** run `shadow` on two English books, then `compact`.
   - First a one-call schema probe per engine. Every measured run is on a copy
     of the book, with reasoning off. The control is the same-run fullB call,
     not a second run (re-analysing re-runs cast detection, so two runs are not
     the same input).
   - Minimum sample per row: 100 units-attempted calls and 200,000 compared
     characters, else the row is "insufficient".
   - The go bars for the default flip (exact definitions in plan 298,
     "Rollout"):
     - units reject rate ≤5% (rule rejects, invalid output and truncation, over
       calls that passed the gate);
     - pooled per-character units-vs-fullA disagreement ≤ pooled
       fullB-vs-fullA disagreement + 0.5 points, over the same records;
     - zero `shift` runs in accepted replies, counting every run;
     - pooled output tokens with reasoning off, of the units attempts plus
       their fallbacks, at most 40% of fullA's, comparing the tokens both
       calls actually emitted, so a model that pretty-prints is measured as
       it is (with-reasoning figures are reported, not gated).
3. **Default-flip PR** (plan 298 decision 4), English only, through
   `UNIT_LANGUAGES`.
4. **Russian, separately:**
   - First, fix the mid-paragraph dash turns in `parseChapterStructure`. That
     changes the structure engine for every Russian book today, so it gets its
     own ticket and its own corpus check.
   - Then a larger Russian replay (the gate worktree can resume when the
     Gemini quota resets).
   - Then a PR that adds `ru` to `UNIT_LANGUAGES`, citing that check.
5. **Other table languages:** each one follows the same route as Russian. That
   is a measurement, then a one-line PR.

**Undo:** set the knob to `full`. Nothing stored changes shape.

## Constraints

- Follow every invariant in plan 298 except number 8. The reply now carries an
  index by design. U1, U5 and U4 are what keep the run from trusting it blindly.
- `full` stays byte-identical to today: prompt, handoff key and result
  (snapshot test).
- The units module is pure: no I/O and no model calls.
- No book text from copyrighted books goes into committed fixtures. Use
  Coalfall.

## Evidence

Every figure in this doc comes from offline measurement of 121 saved Gemini
stage-2 replies on 2026-12-11: two English books and one Russian book, 12 calls.
The reports and data are outside the repo at `C:\Claude\2366-replay-data\`,
because they contain copyrighted book text and must never be committed:

- `2366-replay-report.md`: the gate;
- `calibration-report.md`: the B-trim matcher;
- `presplit-report.md`: shapes D and F, and the boundary, mixing and split-defect
  classes.

The scratch measurement script was not kept. The on-box shadow run is the
re-measurement after the splitter changes.

The English split defects were:

- 63 abbreviations (`Mr.`, `Mrs.`, `Dr.` and the like);
- 9 single-capital initials (`T.`).

## Left to the builder

- **Exact abbreviation lists per language.** Seed English with the common
  honorifics and titles (Mr, Mrs, Ms, Dr, St, Prof, Sr, Jr, Capt, Lt, Col, Gen,
  Rev) plus a rule for a single capital letter followed by a period. Test the
  list on Coalfall plus a synthetic paragraph.
- How `splitUnitSentences` handles CJK. It is not reachable while
  `UNIT_LANGUAGES = ['en']`, so it may be left unimplemented, with a test that
  pins it unreachable.
- Prompt wording inside the rewritten sections.
- *(No longer open.)* The shift check's rule and run lengths are set from the
  calibration (EV-RUN 2, SH-RUN 3, offsets ±1).
- How plan 298's eight tasks are re-cut. The parked PR B children #5499–#5510
  are regenerated from the revised plan. B2, B3, B5 and B7 survive almost as
  written. B1, B4, B6, B8 and B9 change their rebuild and records. B10's run
  sheet gains the English-only gate.
