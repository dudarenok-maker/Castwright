# #6028: calibrating a rule for quoted fragments embedded in narration

**Result: the rule below (R21 at N=6) meets every bar of the brief, so it is chosen and #6030 implements exactly it.** This is the second pass. The first pass (commit a765eb8c) found no rule that met the bar; the owner chose "improve the inputs first, then re-run" on #6029 (2026-12-18), and this document holds both passes side by side. The measurement itself changed no parser file; the rule shipped in #6030, was extended by #6060 and by the PR #6062 review fixes, and the sections "The chosen rule" and "#6062 re-measure" describe it as shipped (`server/src/analyzer/dialogue-structure/parser.ts`, `isEmbeddedNarrationQuote`). R21 at N=6 below is the calibrated core; the shipped rule differs from it only by the additions listed there.

## What was measured

The dialogue parser's `parseQuoteParagraph` emits every quoted run as a `speech` span. #5982 found that in chapters 7 and 8 of the sitting book (manuscript `mns_oyK7Po6BiT`), 38 of 40 narrator-read "spoken" spans were a quoted fragment (a brand, nickname, title, term, saying) inside a narration sentence, not speech. This step measures candidate rules for telling such a fragment from a real quoted spoken line. Each rule is a pure function of the paragraph text, the run's offsets and the language conventions.

## The bar (set before looking at results, not lowered)

On the labelled sample a rule passes only if it reclassifies **0** spans labelled speech, reclassifies at least **90%** of the spans labelled fragment, and at least 35 of the sitting book's labelled fragments. Among passing rules the one with the most fragments caught is chosen; a tie goes to the narrower rule.

## The labelled sample

- **Corpus:** 236 spans drawn with a seeded generator (`mulberry32(6028)`) from the 412 public-domain books, two strata ("net": spans some candidate rule would touch, and "rest"). Labels: **F** fragment, **S** speech, **X** excluded (a written citation, a Bible verse reference, licence boilerplate, a parse artefact; not scored). The sample is byte-identical to the first pass.
- **One relabel, by the owner's instruction.** The first pass labelled the Spanish `las palabras «Soy un asesino»` span as speech. The owner's follow-up on #6029 says a quoted phrase governed by a noun before it counts as embedded, not speech, so that one label changed from S to F. Every other label is unchanged. Counts are therefore F 91, S 84 over all languages (first pass 90 and 85), and F 67, S 34 over the dash languages (`es`, `fr`, `ru`) that the chosen rule applies to. The "before" rows below are given under both labellings.
- **Sitting book:** 53 quoted runs in chapters 7 and 8: 41 F, 10 S (all in chapter 7), 2 X. It appears here as counts only. Of the 41 F, 35 are runs the analyzer read as the narrator (the narrator-read set of #5982) and 6 are not.

Caveats: the corpus sample over-draws the "net" stratum, so recall on it is higher than on a random draw; `ru` has only 196 quoted spans in the corpus and 33 of the 65 sampled are X, so Russian evidence rests mostly on the sitting book; `ja` and `zh` carry almost no fragments in the sample and the chosen rule does not apply to them.

## What changed in the inputs (the owner's four items)

1. **Tag-verb stems for `fr`, `es`, `en`, `de`** (lists below), matched at the start of a word, not anywhere in it. This also fixes the Russian list, which fired inside unrelated longer words. A Russian infinitive does not count as a tag (the `finite` helper below), because "love to say: «…»" introduces a saying, not a turn.
2. **A colon test that sees `:--` and `:—`.**
3. **Adjacency instead of "anywhere in the sentence".** A tag verb counts only when it is joined to the run: after a comma or dash on the right (`«…», dit X`; also when the comma is inside the closing mark, as in `«…,» dit X`), before a colon or comma on the left (`dit X: «…»`), or the word immediately before the run.
4. **A governing noun** (`las palabras «…»`, `le mot «…»`): measured as rules R12, R17 and R20 below. It added nothing on the sample once the relabel was made, so it is not in the chosen rule.

The lists were built from the owner's four lost cases and from general vocabulary, then checked on the rest of the corpus by four read-through audits (next section), not tuned to the labelled sample.

## Results, before and after

Dash-only rules (R3, R5, R6, R8, R10 to R12, R16 to R21) are scored over `es`, `fr`, `ru` and the sitting book. The first-pass rules R1 to R9 keep their first-pass inputs.

| Rule | N | corpus fragments caught | corpus speech lost | sitting fragments caught | sitting speech lost |
|---|--:|--:|--:|--:|--:|
| **Before:** R5, first-pass labels | 5 | 57/66 | 4/35 | 29/41 | 0/10 |
| **Before:** R5, owner's labels | 5 | 58/67 | 3/34 | 29/41 | 0/10 |
| Before: R5 | 1 | 28/67 | 0/34 | 20/41 | 0/10 |
| Before: R9 (all languages) | 5 | 81/91 | 6/84 | 34/41 | 1/10 |
| R10: R5 with word-start stems and the `:--` colon test | 5 | 55/67 | 0/34 | 28/41 | 0/10 |
| R11: R10 with tag test on the 4 words beside the run | 5 | 61/67 | 0/34 | 33/41 | 0/10 |
| R12: R11 plus a noun-governed run | 5 | 61/67 | 0/34 | 33/41 | 0/10 |
| R16: adjacency tag test, no colon test | 5 | 61/67 | 2/34 | 36/41 | 0/10 |
| R18: R16, colon run left alone if a dash turn follows or over 2 words | 5 | 61/67 | 0/34 | 36/41 | 0/10 |
| R18 | 6 | 62/67 | 0/34 | 36/41 | 0/10 |
| R19: R16 and no dash turn after the run at all | 5 | 56/67 | 0/34 | 36/41 | 0/10 |
| R20: R18 plus a noun-governed run | 5 | 61/67 | 0/34 | 36/41 | 0/10 |
| R21: R18 and the run does not end in a comma or semicolon | 4 | 55/67 | 0/34 | 36/41 | 0/10 |
| R21 | 5 | 60/67 | 0/34 | 36/41 | 0/10 |
| **R21 (chosen)** | **6** | **61/67 (91.0%)** | **0/34** | **36/41** | **0/10** |
| R21 | 8 | 61/67 | 0/34 | 36/41 | 0/10 |

The full table for every rule and every N is the harness's `score` output (`6028-scores.json`).

**The bar, for the chosen rule:** corpus fragments 61 of 67 = 91.0% (bar 90%); corpus speech lost 0 of 34; sitting fragments 36 of 41 (bar 35); sitting speech lost 0 of 10, which is every labelled speech span in chapters 7 and 8. On the narrator-read subset alone it catches 33 of 35 (94%). The brief's "35 of the 38" cannot be read literally: this parse yields 35 narrator-read fragments, not 38, and the first pass already compared against the 41 labelled fragments, so this pass does too.

Why N=6 and R21:

- R21 at N=5 catches 60 of 67 = 89.6%, one short of 90%.
- R18 at N=6 catches 62, one more than R21 at N=6, and would be the mechanical winner on the sample. It is not chosen: a further audit of the 117 spans R18 at N=6 touches that R18 at N=5 does not found a real turn lost (a French reply `«Je ne vous demande pas cela,» implora Jekyll`, whose verb is on no stem list) and three borderline ones. All four have the comma inside the closing mark, which R21 leaves alone.
- R20 equals R18 on the sample and touches a few spans more; the narrower rule wins the tie.

## Out-of-sample audit

The owner asked that the lists not be tuned to the labelled sample alone. After each change I drew a fresh random set of the spans the current rule would reclassify, from corpus books, and read every one (one reader; `ru` items are mostly Bible references and licence text, so the audit is really `fr` and `es`). "Real turns" are spans that are a character's spoken line.

| Audit | Pool | Spans read | Real turns reclassified | What it led to |
|---|---|--:|---|---|
| 1 | early R18 at N=5, seed 60291 | 144 | about 15: 11 French turns with the comma inside the closing mark (`«C'est bien,» répliqua …`), 3 Spanish turns, 1 dash-led run | comma inside the closer counts as "a tag follows"; a run that opens with a dash is never a fragment; more stems |
| 2 | seed 60292 | 210 | 5 clear, 4 ambiguous | the colon window widened to 8 words; a tag verb right before the run counts; colon-introduced runs over 2 words are left alone; Russian pre-reform spelling of "tell" |
| 3 | seed 60293 | 203 | 2 clear, 5 borderline | split words at apostrophes (`m'écriai-je`); the tag window before a run is 3 words |
| 4 | seed 60294 (held out; one accented stem was added afterwards) | 204 | 1 clear (`«Je suis de mon temps», répète-t-il`: the stem `répét` missed the accented `répète`), 2 borderline | stems `répèt`; nothing else |
| delta | spans R18 at N=6 touches and N=5 does not, seed 60294 | 117 | 1 clear, 3 borderline | R21's comma test, and N stays 6 for R21 only |

For the chosen rule, audits 4 and "delta" leave **2 borderline spans of 321 read**: a Spanish `a la voz de «pasen» entró …` (a called reply written as a noun phrase) and a French `«Tu bois l'eau de ta citerne» dit la Bible` (a quotation formula). Neither is a clear loss, and the figure is under 1%, but it is not 0: a different reader could count more. #6030 must not claim the rule is lossless, only that it lost none of 34 labelled and about 2 of 321 audited spans.

## The chosen rule: R21 at N=6, in precise words

**What ships is R21 plus the #6060 and #6062 additions, listed under "Shipped additions" at the end of this section.** Conditions 1 to 7 and the pseudo-code are R21 as calibrated; the code blocks that follow are the harness's copy of it (3-word left look-back). The shipped function is `isEmbeddedNarrationQuote` in `server/src/analyzer/dialogue-structure/parser.ts`, and the stem list below is the shipped one.

The rule applies only to a quoted run that `parseQuoteParagraph` found in a paragraph that does **not** open with the dialogue dash, in a language whose conventions have `dialogueOpen` set (today `es`, `fr`, `ru`). For every other language nothing changes. A run is reclassified from `speech` to `narration` when **all** of these hold:

1. there is narration text (a letter or digit) on the left or on the right of the run inside the same sentence;
2. no tag verb is joined to the run (`tagAdj` false, defined below);
3. the run's interior does not start with a dash (`--`, `—`, `–`);
4. if the run is introduced by a colon (`colon2`), it is at most 2 words and no dash turn follows it in the paragraph (`dashRight` false);
5. the run's text does not end in a comma or semicolon (`endComma` false);
6. the run is at most **6** words (`units <= 6`; characters/2 for `ja` and `zh`, which this rule does not touch);
7. the run has no sentence-final punctuation inside it (`.`, `!`, `?`, `…`, `。`, `！`, `？`).

In pseudo-code:

```
reclassify(run) =
     conv.dialogueOpen is set
  && (narrL || narrR)
  && !tagAdj && !dashOpen
  && !(colon2 && (dashRight || units > 2))
  && !endComma
  && units <= 6
  && !anyPunct
```

Everything is computed by this code, copied from the harness (`featurize`, then `addExtras`). `para` is the paragraph, `runStart` the index of the opening quote mark and `runEnd` the index one past the closing mark. A sentence side is cut at the nearest sentence-final mark that is followed by a space or by the end (a closing quote, bracket or `)` after the mark is skipped).

```ts
export function featurize(lang: string, key: string, para: string, runStart: number, runEnd: number, conv: any): Feat {
  const interior = para.slice(runStart + 1, runEnd > runStart + 1 && OPEN_GLYPHS.has(para[runEnd - 1]) ? runEnd - 1 : runEnd);
  const leftAll = para.slice(0, runStart);
  const rightAll = para.slice(runEnd);
  let cut = 0;
  for (let i = leftAll.length - 1; i >= 0; i--) {
    if (/[.!?…。！？]/u.test(leftAll[i])) {
      let j = i + 1;
      while (j < leftAll.length && /["»”’」』)]/u.test(leftAll[j])) j++;
      if (j >= leftAll.length || /\s/u.test(leftAll[j]) || CJK.has(lang)) { cut = j; break; }
    }
  }
  const left = leftAll.slice(cut);
  let rcut = rightAll.length;
  for (let i = 0; i < rightAll.length; i++) {
    if (/[.!?…。！？]/u.test(rightAll[i])) {
      let j = i + 1;
      while (j < rightAll.length && /["»”’」』)]/u.test(rightAll[j])) j++;
      if (j >= rightAll.length || /\s/u.test(rightAll[j]) || CJK.has(lang)) { rcut = i; break; }
    }
  }
  const right = rightAll.slice(0, rcut);
  const trimmed = interior.trim();
  const units = CJK.has(lang) ? Math.ceil(Array.from(trimmed).length / 2) : trimmed.split(/\s+/u).filter(Boolean).length;
  const both = `${left} ${right}`;
  return addExtras({
    lang, key, interior, left, right,
    ctx: para.slice(Math.max(0, runStart - 60), Math.min(para.length, runEnd + 60)),
    units,
    anyPunct: FINAL_P.test(interior),
    endPunct: FINAL_P.test(trimmed.slice(-2)),
    narrL: LETTER.test(left), narrR: LETTER.test(right),
    speechVerb: hasStem(both, conv.speechVerbStems), beatVerb: hasStem(both, conv.beatVerbStems),
    colonBefore: /[:：]\s*$/u.test(left),
    endComma: /[,，、;]\s*$/u.test(trimmed),
    dashTurn: /(^|\s)[—–]\s/u.test(para),
    dashLang: !!conv.dialogueOpen,
    colon2: false, tagAny: false, tagNear: false, governed: false, tagAdj: false,
    dashOpen: /^\s*(--|—|–)/u.test(interior),
    /* a dash turn later in the same paragraph (dialogue continues with dashes) */
    dashRight: /(^|[\s.!?…,;:»”)])(--|—|–)(?=[\s\p{L}«"“¿¡])/u.test(rightAll),
  }, lang);
}
```

```ts
const norm = (t: string) => t.toLowerCase().replace(/ё/g, 'е').replace(/[’]/g, "'");
const tokens = (t: string) => norm(t).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const wordStart = (toks: string[], stems: string[]) =>
  toks.some((w) => stems.some((s) => (s.endsWith('$') ? w === s.slice(0, -1) : w.startsWith(s))));
```

```ts
const finite = (lang: string, toks: string[]) => (lang === 'ru' ? toks.filter((w) => !/(ть|ти|ться|тись)$/u.test(w)) : toks);
  const lt = finite(lang, tokens(f.left)), rt = finite(lang, tokens(f.right));
  const ltAll = tokens(f.left), rtAll = tokens(f.right);
  f.colon2 = /[:：]\s*[-—–―]*\s*$/u.test(f.left);
  f.tagAny = wordStart([...lt, ...rt], stems);
  f.tagNear = wordStart(finite(lang, rtAll.slice(0, 4)), stems) || wordStart(finite(lang, ltAll.slice(-4)), stems);
  /* tagAdj: a tag verb that is joined to the run, not one that merely sits near it: on the right
     after a comma or dash (', said X', ' - said X'), on the left before a colon or comma
     ('said X: «'). A verb with no such connector is narration. */
  const connR = /^\s*[,;–—―-]/u.test(f.right) || /[,;，、]\s*$/u.test(f.interior.trim());
  const connL = /[:：,，]\s*[-—–―]*\s*$/u.test(f.left);
  const colonL = /[:：]\s*[-—–―]*\s*$/u.test(f.left);
  f.tagAdj = (connR && wordStart(finite(lang, rtAll.slice(0, 3)), stems))
    || (connL && wordStart(finite(lang, ltAll.slice(colonL ? -8 : -4)), stems))
    || wordStart(finite(lang, ltAll.slice(-3)), stems);
```

Only `tagAdj`, `colon2`, `dashRight`, `dashOpen`, `endComma`, `anyPunct`, `units`, `narrL`, `narrR` are used by the chosen rule (`tagAny`, `tagNear`, `governed` and `colonBefore`, `speechVerb` belong to the other candidates). `endComma` is `/[,，、;]\s*$/u.test(trimmed)` on the trimmed interior, and `anyPunct` is `FINAL_P.test(interior)` with `FINAL_P = /[.!?…。！？]/u`.

### Shipped additions to R21 (#6060 and the #6062 review fixes)

All of these only ever turn a would-be reclassification back into speech (the replay below shows 0 speech spans added in any book). They are measured under "#6062 re-measure".

- **A. Postposed tag (#6060, fr and es only).** The first word right after the closing mark is a tag verb (a stem from the list below): a comma or dash may sit between, and a French inversion pronoun may follow. `«…» dit-il`, `«…» pensa X`, `«…» dijo Pedro` stay speech.
- **B. Left look-back N=4 (#6062).** Condition 2's last clause reads the 4 words before the run, not 3 (`EMBEDDED_QUOTE_LOOKBACK = 4`). The 3-word and 8-word windows after a colon and the 4-word window after a comma are unchanged.
- **C. Clitic skip (#6062).** Clitic and reflexive pronouns after the closer are skipped before addition A's first-word test: fr `me te se lui leur nous vous le la les`, `m' t' s' l'`; es `me te se le les lo la los las nos os` (`«…» lui dit Paul`, `«…» se demanda Paul`, `«…» le dijo Pedro`).
- **D. fr inversion (#6062).** Any fr `<verb>(-t)-il/-elle/-ils/-elles/-on` straight after the closer is a tag, whatever the verb.
- **E. ru `», —` (#6062).** For `ru`, a comma, a dash and then a word straight after the closer is the author's-words tag construction, so the run stays speech.
- **F. Beat-verb entries in the stem list (#6062).** The conventions' `speechVerbStems` and `beatVerbStems` (`lang/<lang>.ts`) are NOT joined to the list: they are written for a substring test, not for a word start, so a join re-adds `cont` (`contra`), `rí` (`río`), `cri` (`crime`), `rit`, `пожа` (`пожар`, `пожалуй`) and `отрез` (`отрезок`), and a fragment beside one of those becomes speech again. The list below already covers the speech verbs word-shaped; addition F is only the beat verbs it lacked, written as word-shaped entries at the end of each language's list: es `asintió sonrió suspiró frunció encogió rió$`, fr `hocha sourit soupira fronça haussa rit$`, ru `кивн улыбн вздохн нахмур помолча покача` and the whole words `пожал$ пожала$ пожали$`.
- **G. `[n]` footnote skip (#6062).** A bracketed numeric footnote marker (`[8]`, `[12]`; digits only) straight after the closer is skipped before addition A's first-word test, so `"…"[8] comenzó a gritar Plutón` keeps its tag verb as the first word. Pass 4 extended the same skip to the comma-right test (the tag verb within 3 words after a comma or dash) and to the ru `», —` test: `"Raphel mai amech isabi almi"[40], empezó a gritar la fiera boca` (`pg/es/57303.txt`) was narration with the marker unskipped there, and is speech now (0 fragments lost; bars unchanged).
- **H. es postposed-only verbs (#6062 pass 3).** `advirt`, `repetía` and `reflexionaba` (forms the list does not enumerate: `advirtió`, the imperfects; `repetía` also covers `repetían` as a word start) count as a tag only as the first word after the closer, in addition A's test. They are a separate constant (`EMBEDDED_QUOTE_POSTPOSED_STEMS`), not part of the list below, and are not tested in the look-back: joined to the list they would also keep `repetía entre sollozos el «mea culpa»` and `advirtió á los «camaradas»` as speech (two fragments lost). Five corpus lines read as narration before this (`pg/es/52597.txt` ×2, `55514.txt`, `25640.txt`, `61851.txt`) and read as speech now. The list is pinned to the block under "The es postposed-only stems" below by `embedded-quote-stems-doc.test.ts`.
- **I. The language file's speech verbs, after the closer only (#6706).** `speechVerbStems` (`lang/<lang>.ts`) are tested against the same first word as addition A, for `es`, `fr` and `ru` (for `ru` that test reads these stems alone). A `ru` infinitive there is no tag. They are never tested before the run or in the comma-right window: see "#6706 re-measure".

Pseudo-code of the shipped rule, with the calibrated `tagAdj` extended by B and the additions applied in the order the code applies them (all after conditions 1, 3, 5, 6 and 7, which are cheap exits):

```
reclassify(run) =
     conv.dialogueOpen is set
  && (narrL || narrR)              // narrR reads the right side with a leading `[n]` skipped (G)
  && units <= 6 && !anyPunct && !endComma && !dashOpen
  && !tagAdj                       // right (`[n]` skipped, G): comma/dash then a stem in the next 3 words;
                                   // left: after a colon the 8 words before, after a comma the 4,
                                   //       and in any case the 4 words before (B)
  && !(ru && right (`[n]` skipped) matches `, —` word)          // E, with G
  && !(fr/es && first word after the closer is a stem           // A, with G, C and D:
       or fr inversion)             //   skip `[n]`, skip clitics, then test
  && !(first word after the closer is a `speechVerbStems` stem) // I, es/fr/ru
  && !(colon2 && (dashRight || units > 2))
```

Known limit: a stand-alone spoken sentence followed by a footnote marker (`«Ven aquí»[3].`) is not fully covered. The `[n]` skip reaches condition 1, the comma-right and ru tests and addition A, but the sentence cut (it does not end a sentence at `.[3] `) and the left look-back (it counts a marker as a word) still count the marker. Measured at 0 real-corpus spans.

The stem list the code tests is the list below, beat-verb entries (F) included, plus the first-word-only es entries of H.

### The tag-verb stems the rule uses (`TAG_STEMS`)

A stem matches the start of a word. A stem ending in `$` must equal the whole word. Words are the sentence side lower-cased, `ё` folded to `е`, split on anything that is not a letter or digit. The `en` and `de` lists in the harness are not used by this rule (it does not apply to those languages) and are not reproduced here. This block is the code's list exactly (`EMBEDDED_QUOTE_TAG_STEMS` in `parser.ts`, the beat-verb entries of addition F at the end of each list); `server/src/analyzer/dialogue-structure/embedded-quote-stems-doc.test.ts` fails if the two differ. Relative to the harness copy the calibration ran on, `s'écri` and `s'exclam` are gone (the tokenizer splits on the apostrophe, so they never matched), `écri` and es `pensé` are added, the fr `rican`, `disoit` stems are added, and the duplicate `ответил` is dropped.

```ts
  fr: ['dit$', 'dites$', 'disent', 'disant', 'admit', 'admet', 'dis$', 'disai', 'disa$', 'dire', 'dira', 'demand', 'répond', 'répon', 'réplique', 'répliqu', 'murmur', 'cria', 'crie', 'écri', 'soupir', 'ajout', 'repri', 'lanç', 'rétorqu',
    'continu', 'interromp', 'observ', 'remarqu', 'affirm', 'assur', 'promis', 'averti', 'déclar', 'pensa', 'pensai', 'pense$', 'songea', 'fit$', 'fis$', 'balbuti', 'bégay', 'proféra', 'gémi', 'hurl', 'prononç',
    'exclam', 'riposta', 'insist', 'conclu', 'poursuiv', 'objecta', 'ordonn', 'suppli', 'chuchot', 'grommel', 'marmott', 'sanglot', 'rugi', 'répét', 'répèt', 'expliqu', 'raconta', 'avoua', 'confia',
    'reprit', 'dirent', 'commenç', 'commenc', 'poursuivit', 'enchaîn', 'rugit', 'lâcha', 'jeta$', 'cria$', 'ditil', 'dit-', 'questionn', 'interrog', 'siffl', 'souffl', 'glapi', 'beugl', 'rican', 'disoit',
    'hocha', 'sourit', 'soupira', 'fronça', 'haussa', 'rit$'],
  es: ['dijo', 'dije', 'dice', 'dicho', 'decir', 'dicie', 'dicen', 'decía', 'decia', 'diciendo', 'pregunt', 'respond', 'respuesta$', 'susurr', 'grit', 'murmur', 'exclam', 'contest', 'añad', 'insist', 'coment', 'contó', 'cont$',
    'continu', 'interrump', 'observ', 'manifest', 'asegur', 'afirm', 'advier', 'advert', 'replic', 'repit', 'rugi', 'gimi', 'balbuce', 'tartamude', 'ordenó', 'mandó', 'suplic', 'pensó', 'pensé', 'pensab', 'declar',
    'explic', 'objet', 'prosigu', 'sollozó', 'rezong', 'cantó', 'comenzó', 'prosiguió', 'repuso', 'replicó', 'gruñ', 'bram', 'chill', 'vocifer', 'llamó', 'lloró', 'sugiri', 'propus', 'inquiri',
    'asintió', 'sonrió', 'suspiró', 'frunció', 'encogió', 'rió$'],
  ru: ['сказа', 'говор', 'ответил', 'отвеч', 'ответ$', 'спрос', 'спраш', 'переспрос', 'прошепт', 'шепн', 'шепт', 'крикн', 'крича', 'кричал', 'воскликн', 'восклиц', 'произнес', 'произнос', 'поинтерес',
    'пробормот', 'бормот', 'буркн', 'отрезал', 'заметил', 'замеч', 'добавил', 'добавл', 'продолжил', 'продолж', 'протянул', 'оборвал', 'согласил', 'возразил', 'возраж', 'предложил', 'попросил', 'прошипел',
    'рявкн', 'отозвал', 'откликн', 'подтвердил', 'объяснил', 'пояснил', 'промолвил', 'заявил', 'осведомил', 'уточнил', 'отмахн', 'проворчал', 'заворч', 'проворч', 'промямл', 'выдохн', 'повторил', 'напомнил',
    'поправил', 'перебил', 'вмешал', 'признал', 'усмехн', 'хмыкн', 'фыркн', 'засмея', 'молвил', 'вскричал', 'вскрикн', 'подумал', 'сообщил', 'спрашив', 'шепнул', 'рассказ', 'разсказ', 'изрек', 'изреч', 'вымолв', 'отозв',
    'кивн', 'улыбн', 'вздохн', 'нахмур', 'помолча', 'покача', 'пожал$', 'пожала$', 'пожали$'],
```

Cyrillic appears in this document only in the code blocks (the Russian stem list above, the infinitive endings and the `ё` fold) and in two prose mentions of the letter `ё`: it is the rule's own vocabulary, not text from any book.

### The es postposed-only stems (addition H)

Tested only against the first word after the closer, in addition to `TAG_STEMS`. This block is the code's list exactly (`EMBEDDED_QUOTE_POSTPOSED_STEMS` in `parser.ts`); the same test fails if the two differ.

```ts
  es: ['advirt', 'repetía', 'reflexionaba'],
```

## Corpus-wide effect of the chosen rule

All quoted spans the parser emits from non-dash paragraphs, and how many R21 at N=6 would turn into narration:

| | es | fr | ru |
|---|--:|--:|--:|
| all quoted spans | 5706 | 8371 | 196 |
| R21 at N=6 | 1406 | 1523 | 64 |
| R21 at N=5 (for comparison) | 1368 | 1466 | 63 |
| first-pass R5 at N=5 (for comparison) | 1164 | 1341 | 64 |

R21 touches a quarter to a fifth of the quoted spans in `es` and `fr`, which is what the audit reads as mostly quoted words, titles and terms in narration.

## Examples (public-domain text from the corpus, abridged)

Fragments the rule reclassifies:

- `es` "Y la palabra «espía» tomaba en sus labios…" (a word)
- `fr` "Le mot de «royaume de Dieu» exprime…" (a term)
- `fr` "…sous le nom de «Chloris»…" (a name)
- `es` "Y la «bella sombrerera», como la llamaba Isidro…" (a nickname)

Speech the rule correctly leaves alone:

- `fr` «C'est bien,» répliqua mon visiteur (comma inside the closing mark, tag verb)
- `fr` «Lisons,» m'écriai-je (tag verb after the comma)
- `fr` «Je suis de mon temps», répète-t-il (tag verb after the comma)
- `es` «Gracias, hermosa;» contestó el galán (semicolon inside the closing mark)
- `fr` …ces deux terribles: «Je vous en veux». (colon, 4 words, a dash turn follows)

Speech it wrongly reclassifies (the 2 borderline ones above): `es` "…a la voz de «pasen» entró Esclavitud…", `fr` "«Tu bois l'eau de ta citerne» dit la Bible".

## What is not solved

- Whole-sentence quotations with no narration beside them (a proverb, a brand after a dash), and a run with sentence-final punctuation inside: 5 of the 41 sitting fragments stay speech. They are the price of the "0 speech lost" bar.
- The rule is blind outside `es`, `fr`, `ru`. In `de` and `en` the quote mark is the dialogue convention, and the all-language rules (R2, R4, R9) lost 4 to 15 real turns on the sample at N=5.
- The dash-reopen case (narration reopened as speech by a dash, the 40th entry of #5982) is a different mechanism and out of scope, as is the metric in `server/src/store/attribution-health.ts`.

## Replay

Step 3 of the chain (#6031) replays the shipped parser over the whole corpus and over the sitting book, once before the change and once after it, and compares speech spans paragraph by paragraph. The rule replayed is #6030's rule as extended by #6060 (a quote followed directly by a tag verb stays speech, for `fr` and `es`; commit `11672c93`) and by the #6062 review fixes ("#6062 re-measure" below). The figures in this section were re-run after the pass-4 fix (the final rule: the #6062 review fixes, the follow-up that removed the conventions' stem union, addition H, and the footnote skip extended to the comma-right test); before #6062 the corpus table read `es` 1,105 paragraphs / 27,810 after / 1,401 removed, `fr` 1,167 / 32,210 / 1,511, `ru` 33 / 132 / 64, total 2,305 / 360,545 / 2,976.

**Method.** The "before" parser is `git show 95592d51~1:server/src/analyzer/dialogue-structure/parser.ts`, the file as it was immediately before #6030, exported to a scratch directory with its relative imports pointed at the worktree's files. The "after" parser is the worktree's. Nothing is toggled behind a flag. A paragraph is "changed" when its span kinds or its set of `speech` spans differ.

**Corpus (231 books, 484,223 paragraphs, 363,521 speech spans before).**

| lang | books | books changed | paragraphs changed | speech before | speech after | removed | added |
|---|--:|--:|--:|--:|--:|--:|--:|
| de | 40 | 0 | 0 | 36,636 | 36,636 | 0 | 0 |
| en | 40 | 0 | 0 | 88,397 | 88,397 | 0 | 0 |
| es | 40 | 37 | 1,092 | 29,211 | 27,830 | 1,381 | 0 |
| fr | 40 | 35 | 1,145 | 33,721 | 32,238 | 1,483 | 0 |
| ja | 22 | 0 | 0 | 13,587 | 13,587 | 0 | 0 |
| ru | 9 | 8 | 32 | 196 | 133 | 63 | 0 |
| zh | 40 | 0 | 0 | 161,773 | 161,773 | 0 | 0 |
| total | 231 | 80 | 2,269 | 363,521 | 360,594 | 2,927 | **0** |

Speech spans added: 0 in every language and in every book. Against the first replay of #6030 alone (removed 1,406 `es`, 1,523 `fr`, 64 `ru`), #6060 gave back 5 `es` and 12 `fr` spans (the genuine turns with a tag verb right after the closing mark) and the #6062 fixes give back a further 20 `es`, 28 `fr` and 1 `ru` (25 `es`, 40 `fr` and 1 `ru` in all, 66 spans; the 5 and 12 are the #6060 measurement at `11672c93`, the rest is the difference to this head's figures; 5 of the `es` 20 are addition H and 1 is the pass-4 footnote skip).

**The sitting book (manuscript id `mns_oyK7Po6BiT`), chapters 7 and 8, parser level.** Only counts leave the process. All 34 labelled spans of chapter 7 and all 19 of chapter 8 were found in the book's chapters.

| | speech before | speech after | removed | added | labelled fragments still speech | labelled genuine speech still speech |
|---|--:|--:|--:|--:|--:|--:|
| chapter 7 | 163 | 143 | 20 | 0 | 4 of 24 | 10 of 10 |
| chapter 8 | 170 | 154 | 16 | 0 | 1 of 17 | none labelled |

The fragments fall from 24 to 4 and from 17 to 1 as speech spans, and every labelled genuine line stays speech. (Chapter 7 reads the same as it did before #6062; a build that joined the conventions' stems whole kept two more chapter-7 fragments as speech, 6 of 24, see "#6062 re-measure".) These are parser-level counts of `speech` spans in the structure the parser emits; the analyzer-level figures (23 of 163 and 17 of 170 narrator-read spoken spans before) are owed by the on-box row B113.

**Sample check.** A fresh seeded draw (`mulberry32(6062)`) of 54 spans from the 2,933 removed at head `008a8be4` (before addition H; 6 of those spans are now speech) (14 `ru`, 20 `es`, 20 `fr`) was read in context. All 54 are embedded fragments by the #5982 definition: a name, a nickname, a title, a term, a one-word gloss, a defined term in licence boilerplate, or an English gloss in a footnote. The genuine spoken line the earlier draw found, `es` `"Pape satán, pape satán aleppe"[8] comenzó a gritar Plutón` (its tag verb sits behind a footnote marker `[8]`), is no longer among the removed spans (addition G keeps it speech). (The first replay, before #6060, drew one genuine turn in 54 and found at least 7 in a heuristic scan.) The earlier version of this paragraph claimed that a scan for "a quote followed within a few characters by a speech verb" found 0 among the removed spans; that scan could not see a verb the rule's own list misses, so its 0 measured the stem list, not the loss, and is withdrawn. The check that does not depend on the list is grammatical: a French inversion (`<verb>(-t)-il/-elle/-ils/-elles/-on/-je/-tu/-nous/-vous`) straight after the closer is a tag by construction, and 0 of the removed `fr` spans have one at this head. Neither check is a full audit: a lost turn with no tag verb beside it would not be found.

**Not done here.** The replay cannot say what the analyzer does with the changed structure on a real book; B113 in `docs/testing/onbox-acceptance-register.md` owes that.

The re-run command is under "How to re-run".

## #6062 re-measure: the tag test after the PR review, and the left look-back N

The review of PR #6062 found genuine turns the tag-verb test still dropped: a clitic or reflexive pronoun before the verb (`«Viens» lui dit Paul`, `«Pourquoi pas» se demanda Paul`, es `«Vámonos ya» le dijo Pedro`), a verb on no list (fr `sourit-il`, `lut-il`, es `pensé`, ru `улыбнулся` after `», —`), the dead stems `s'écri` and `s'exclam` (the tokenizer splits on the apostrophe, so no token ever contained one: `s’écrièrent` never matched), and a tag verb more than 3 words before the run. The fixes, all in `isEmbeddedNarrationQuote`:

- clitic and reflexive pronouns after the closer are skipped before the first-word test (fr `me te se lui leur nous vous le la les`, `m' t' s' l'`; es `me te se le les lo la los las nos os`);
- a bracketed numeric footnote marker straight after the closer is skipped too (`"Pape satán, pape satán aleppe"[8] comenzó a gritar Plutón`, `[12]`; numeric brackets only), so the verb behind it is still the first word; re-measured after this change: corpus 61/67 fragments caught, 0/34 speech lost, sitting 36/41 and 0/10, unchanged;
- any fr inversion `<verb>(-t)-il/elle/on/ils/elles` straight after the closer is a tag, whatever the verb (`fait`/`font` no longer need a special case);
- ru `», —` followed by a word is a tag (the author's-words construction);
- the beat verbs of the language's own `beatVerbStems` (`sourit`, `sonrió`, `кивн` and the rest) are added to the rule's list as word-shaped entries (addition F). Joining the conventions' `speechVerbStems` and `beatVerbStems` whole was tried first and reverted after review: those lists are written for a substring test, and as word-start stems `cont`, `rí`, `cri`, `rit`, `пожа` and `отрез` made a fragment beside `contra`, `río`, `crime`, `пожар` or `отрезок` speech again (`dit` likewise, where the rule's own list deliberately has `dit$`). Against a build with no join at all, the joined build kept 25 more spans as speech on the corpus (22 `es`, 3 `fr`), about 24 of them fragments, and lost the sitting book one fragment; the word-shaped entries keep 0 more spans than the no-join build (measured with the same span diff), so every figure below is the no-join figure;
- `s'écri` and `s'exclam` are dropped, `écri` and es `pensé` added.

**The owner's decision (2026-12-19), for the left look-back:** widen it from 3 words to the smallest N (4, then 5) that still meets the bars on this corpus: 0 genuine speech lost, and fragment catches no lower than the N=3 figure (61 of 67). Both are measured here with all the fixes above applied.

**Method.** The labelled sample (`6028-sample.json` with the owner's `6028-labels.json`, the `es`, `fr`, `ru` items) and the sitting book (`6028-sitting-ch78.json`, its labels) are run through the shipped `parseChapterStructure`, not through the harness's `R21` copy. A labelled run counts as reclassified when no `speech` span covers its interior start in the paragraph's parse. Every other part of the rule is the shipped one; only `EMBEDDED_QUOTE_LOOKBACK` changes between rows.

| look-back N | corpus fragments caught | corpus speech lost | sitting fragments caught | sitting speech lost |
|--:|--:|--:|--:|--:|
| the head before #6062 (N=3, no fixes) | 61/67 | 0/34 | 36/41 | 0/10 |
| 3, all fixes | 61/67 | 0/34 | 36/41 | 0/10 |
| **4, all fixes (chosen)** | **61/67** | **0/34** | **36/41** | **0/10** |

N=4 is the smallest N that meets both bars, so N=5 was not run. The corpus bars hold at N=4 with the same 6 fragments missed as at N=3. The owner's two bars are on the corpus sample; the sitting book is reported for completeness: it stays at 36 of 41 fragments caught, at N=3 and at N=4. An earlier build that joined the conventions' stems whole fell to 35: a Russian `поезда, "Ташкент-Москва", пожалуй, одного …` has `пожалуй` in its tag window, which the Russian beat stem `пожа` (`ru.ts`, `beatVerbStems`) starts as a word start. The curated list has only whole-word `пожал$`/`пожала$`/`пожали$` (`пожал плечами`), which `пожалуй` does not match. Against the span diff of a no-join build the shipped list differs by 0 spans in either direction on the corpus.

Pass 3 (addition H) re-measured through the shipped parser: corpus 61/67 fragments caught, 0/34 speech lost; sitting 36/41 and 0/10, all unchanged. Pass 4 (the `[n]` skip extended to the comma-right and ru `», —` tests) re-measured with `6028-shipped-score.mts` (`CW_REPO` set to the worktree): corpus 61/67 and 0/34, sitting 36/41 and 0/10, unchanged; the replay against pre-#6030 `main` gives removed `es` 1,381, `fr` 1,483, `ru` 63 (2,927), added 0.

The new rows are pinned as tests in `server/src/analyzer/dialogue-structure/parser.test.ts` (`#6062`, one per reported input).

## #6706 re-measure: the language files' speech verbs

The rule's own lists lack verbs that `speechVerbStems` holds, so `«Entra», argumentó Ana.` read as a quoted word. The owner's decision (2026-12-29): let the rule use the shared stems, and keep the change only if it still meets the bar above. Two forms were measured against `main` at `18d9bdd9`.

| form | corpus fragments caught | corpus speech lost | sitting fragments caught | sitting speech lost | test books: narration to speech | speech to narration |
|---|--:|--:|--:|--:|--:|--:|
| `main` | 61/67 | 0/34 | 36/41 | 0/10 | | |
| stems joined to the whole tag test (rejected) | 61/67 | 0/34 | 36/41 | 0/10 | 22 (`es` 18, `fr` 4, `ru` 0) | 0 |
| **stems as the first word after the closer only (shipped)** | **61/67 (91.0%)** | **0/34** | **36/41** | **0/10** | **2 (`es` 2, `fr` 0, `ru` 0)** | **0** |

- **Why the join was rejected although it meets the two figures.** All 22 spans it turns into speech were read: all are fragments, none is a spoken line. It also fails four of the #6062 look-alike tests (`contra`, `crime`, `dite`, `отрезок`), for the reason addition F gives. The labelled sample holds none of these shapes.
- **What the shipped form costs.** Both of its 2 spans were read and both are fragments: the stem `cont` matches `contra`, and an English word in a glossary entry. No spoken line that the change recovers occurs in the test books; the issue's shape is proved by invented sentences only.
- **Test books:** 226 Gutenberg texts (`es` 40, `fr` 40, `ru` 9, `en` 40, `de` 39, `ja` 22, `zh` 36); ids 52200, 52205, 25286 and 24156 were not opened. `en`, `de`, `ja` and `zh` do not change (the rule does not apply to them). The 18 PDNC English novels do not change either.
- The two pinned counts of `tier-sweep.test.ts` for `ru` moved by 4 each (241 to 245, 628 to 632): generated shapes with an unclosed run before a Russian "she said", which now keep the turn as speech.

## How to re-run

The harness is `C:\Claude\castwright-corpus\6028-embedded-quote-sweep.mts`, outside the repo, beside the earlier harnesses. It imports the parser from the worktree through `2288-corpus-lib.mts` (set `CW_REPO`). From the worktree as working directory:

```
npx tsx C:\Claude\castwright-corpus\6028-embedded-quote-sweep.mts sweep            # counts, sample and audit draw
npx tsx C:\Claude\castwright-corpus\6028-embedded-quote-sweep.mts score            # RESULT line per rule and N
npx tsx C:\Claude\castwright-corpus\6028-embedded-quote-sweep.mts sitnarr R21 6    # sitting-book split, counts only
npx tsx C:\Claude\castwright-corpus\6028-embedded-quote-sweep.mts detail R21 6     # lost speech and missed fragments
```

Inputs: the corpus under `C:\Claude\castwright-corpus\books\<lang>\*.txt`; the labels `6028-labels.json` (corpus, keyed by index into `6028-sample.json`; the first-pass labels are kept as `6028-labels.v1.json`) and `6028-sitting-labels.json`; and `6028-sitting-ch78.json`, a private scratch extract of the sitting book's chapters 7 and 8, located by manuscript id `mns_oyK7Po6BiT` with a read-only search of the workspace's `state.json` files. That scratch file is never committed. Two runs of `sweep` print the identical summary line, and the sample and counts files hash identically.

The replay (#6031) is `C:\Claude\castwright-corpus\6028-replay.mts`. Export the pre-#6030 parser (`git show 95592d51~1:server/src/analyzer/dialogue-structure/parser.ts`) to a scratch file with its relative imports rewritten to the worktree's files, then from the worktree's `server` directory:

```
npx tsx C:\Claude\castwright-corpus\6028-replay.mts <path to the exported pre-#6030 parser> sitting
```

It prints the per-language and per-book counts, and with `sitting` the chapter 7 and 8 counts (counts only; the sitting book is found by manuscript id and read-only). It writes `6028-replay-removed.json` (corpus text only) and `6028-replay-summary.json` beside itself.
