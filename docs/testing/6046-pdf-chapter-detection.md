# #6046 - PDF chapter under-detection: reproduction and diagnosis

**Outcome: reproduced in the owner's own PDF library, not in Gutenberg-derived PDFs.** A
sweep of 84 local PDFs (81 with a sibling EPUB to compare against) shows the reported shape
widely. The dominant, fixable mechanism is a chapter opener the extractor delivers as a
**bare numeral on its own line** (`1`, `2.`), which `parseText` never treats as a heading.
A committed public-domain fixture reproduced it; the fix (#6054) shipped in the same PR and
the fixture's test (`pdf-real.test.ts`) is now a plain `it` that passes.

## Library sweep (anonymised aggregates)

Script: [`6046-library-sweep.mjs`](6046-library-sweep.mjs) (`npx tsx`, library root from
`CALIBRE_LIBRARY_DIR`, output to `SWEEP_OUT_DIR`). The books are commercial; per-book tables
and text dumps stay outside the repo, and books are referred to only by sorted index. Baseline
on the unchanged parser, saved for #6054 to compare against: `6046-calibre-sweep/before`
in the local corpus directory (`results.json`, `results.csv`).

| Measure (81 PDFs with a sibling EPUB) | Count |
| --- | ---: |
| PDF chapter count within 20% of the EPUB's | 33 |
| PDF has at most half the EPUB's chapters (EPUB has 3 or more) | 36 |
| PDF parsed to a single chapter | 18 |
| Largest PDF chapter holds 90% or more of the text | 32 |
| PDF has at least one chapter body under 500 characters | 40 |

The 3 PDFs without an EPUB and 1 unreadable file are not in the table. The EPUB count is a
reference, not ground truth: some EPUBs split by file, not by chapter.

### Mechanism, by class (the 36 under-detected books)

I looked at the extracted text around each expected opener and classified each book by what
the text carries. Counts are approximate (heuristic line counts, see `6046-library-sweep.mjs`
and the classifier run in the corpus directory).

| Class | Books | What the extracted text carries | Why `parseText` rejects it |
| --- | ---: | --- | --- |
| A. Bare-numeral openers | 13 | one line holding only a number (`7`, `7.`) or a roman numeral, blank lines around it, then the first paragraph | `CHAPTER_HEADING_RE` (`text.ts` ~:94) needs a keyword plus a number (`Chapter 7`), a standalone word (`Prologue`), a CJK form or a `#` prefix; a lone number matches none, and the loop test at ~:391 never fires |
| B. Keywordless all-caps openers | 7 | a short all-caps line, typically a character or place name, no `Chapter` word | same regex: no keyword, so no match |
| C. No recoverable heading | 16 | only scene breaks (`* * *`), dated or timestamped entries, email headers, or nothing between chapters | nothing for any text detector to find; the EPUB's chapters come from file structure or the outline |

Class A is the reported shape ("2 chapters, nearly all text in one" when a stray
`Prologue` or two matches) and is the one a narrow, safe change can fix. Class B is detectable
but risky (an all-caps line is also a speaker label, a sign, a shout). Class C is the
outline/design question in the brief (method step 6): not fixable by heading detection.
The text carrying a bare numeral also shows drop-cap artefacts (a first letter split from its
word, `H igh`), a separate cosmetic defect in the extracted text.

**Same-text TXT comparison.** The TXT path shares `parseText`, so a TXT with bare-numeral
headings is under-detected too; the reporter's "TXT parsed correctly" most likely had
`Chapter N` headings that the PDF typesets as a bare numeral (a styled number on its own).

## Fixture and test

`server/src/parsers/__fixtures__/gutenberg-alice-bare-numeral.pdf` (77,648 bytes) and
`.txt`: Project Gutenberg #11 chapters I-IV, headings rewritten to bare numerals set large and
centred, built by [`6046-make-fixture.mjs`](6046-make-fixture.mjs). The case in
`pdf-real.test.ts` expects 4 chapters, each with a body over 500 characters. It runs under
`vitest.config.slow.ts` (the default config excludes `pdf-real.test.ts`). It was first
committed as an `it.fails` that reproduced the defect (`expected [ { id: 1, title:
'Chapter 1', ... } ] to have a length of 4 but got 1`); the fix flipped it to a plain `it`.
The expected count is the number of source chapters (what the EPUB reports), not a TXT
parse: the TXT twin carries the same numerals and also parses to one chapter.

A second fixture, `folio-header-roman.pdf` (built by
[`6046-make-folio-fixture.mjs`](6046-make-folio-fixture.mjs)), is a roman-headed book with a
page number drawn first on every page. Its case in `pdf-real.test.ts` asserts that version 5
keeps the version 4 chapter split instead of cutting one chapter per page.

## Recommended fix for #6054 (as proposed; what shipped differs, see "The fix")

Add a normalisation step in `pdf.ts`, **before** `parseText`, and nowhere else:

1. Find lines that are only an Arabic number (optionally with a trailing `.` or `)`) with a
   blank line before and after. (Shipped: a blank line before only, plus a following line of
   at least 3 characters.)
2. Accept them only as a **run**: at least 3 such lines, values strictly ascending by 1 from
   1 (or from a starting value within the run), with a body of at least ~200 characters between
   consecutive ones. This rejects page numbers (which would repeat on every page and sit at
   page ends), list items and years. (Shipped: the run must start at 1.)
3. Rewrite each accepted line to `Chapter N` so the existing detector and its subtitle merge
   apply unchanged.

Why it cannot break the TXT path: it lives in `pdf.ts`, so `text.ts` and the TXT/MD/EPUB
callers are untouched; the run test keeps a PDF that has running page numbers (a number on
every page, not ascending-by-chapter spacing) from being rewritten. Roman-numeral-only
openers (class A, smaller share) can reuse the same run test with a roman-value ascent, but
need a stricter guard because `I` is also a pronoun. Class B and C are out of scope for #6054.

## Side findings (Gutenberg experiments; not the reported defect)

1. A running header or footer PDF can over-split: a wrapped body line starting with
   `introduction` or `epilogue` passes `CHAPTER_HEADING_RE` (one extra chapter in two books).
2. Roman-numeral-only headings are not detected in TXT either; see class A and item 3 below.

## Earlier Gutenberg experiments

See "What was tried"; none of those PDFs reproduced the defect.

## What was tried

Script: [`6046-make-pdfs.mjs`](6046-make-pdfs.mjs) (Playwright Chromium, run from a scratch
directory). Sources: Gutenberg `pg<id>-images.html`, `pg<id>.txt` and `.epub.noimages`,
downloaded with `curl` on 2026-12-17. Counts below are `chapters.length`; the TXT column is
`parseText(txt, { format: 'plaintext' })` and every PDF column is `parsePdf` (which ends in the
same `parseText`).

PDF routes:

| Route | How it was made |
| --- | --- |
| plain | Gutenberg HTML, `page.pdf({ format: 'A4' })` |
| hf | same, `displayHeaderFooter: true`, title header, page-number footer |
| txt | the plain-text edition printed as monospace `<pre>` (a "print from a text editor" PDF) |
| cal | Gutenberg EPUB converted with Calibre `ebook-convert` defaults |

| Book (Gutenberg id) | TXT | plain | hf | txt | cal |
| --- | ---: | ---: | ---: | ---: | ---: |
| Frankenstein (84) | 33 | 31 | 32 | 33 | 31 |
| Alice in Wonderland (11) | 19 | 18 | 19 | 19 | 18 |
| Dracula (345) | 35 | 34 | 34 | 35 | 35 |
| Hound of the Baskervilles (2852) | 22 | 21 | 22 | 22 | 21 |
| The Invisible Man (5230) | 35 | 34 | 35 | 35 | 35 |
| The Time Machine (35) | 10 | 9 | 9 | - | 9 |
| Jekyll and Hyde (43) | 7 | 7 | 6 | - | 6 |
| Pride and Prejudice (1342) | 72 | 68 | 69 | 72 | - |
| Moby Dick (2701) | 161 | 157 | 163 | 161 | - |
| Dorian Gray (174) | 28 | 27 | 29 | 28 | - |
| Call of the Wild (215) | 14 | 13 | 16 | 14 | - |
| Huckleberry Finn (76) | 91 | 90 | 90 | 91 | - |
| Tom Sawyer (74) | 62 | 57 | 59 | 62 | - |
| Great Expectations (1400) | 68 | 66 | 68 | 68 | - |
| A Tale of Two Cities (98) | 56 | 54 | 56 | 56 | - |
| Jane Eyre (1260) | 46 | 45 | 45 | 46 | - |
| Wuthering Heights (768) | 41 | 40 | 40 | 41 | - |
| The Awakening (160) | 7 | 7 | 6 | 7 | - |
| Treasure Island (120) | 19 | 18 | 18 | - | - |
| The Jungle Book (236) | 7 | 6 | 6 | 7 | - |

Largest chapter body as a share of the extracted text stayed in line with the TXT in every
case (for example Pride and Prejudice 29,379 of 737,550 characters; Jane Eyre 59,932 of
1,042,049). The `txt` route matched the TXT count in all 18 books where it was run.

## What the differences are (all small, none the reported shape)

1. **PDF is one or two chapters short of the TXT** (plain/cal columns). Not
   diagnosed per book; the `txt` route (same text, no HTML) matches the TXT exactly, which
   points at differences between the HTML and TXT editions' front and back matter rather than
   at PDF extraction losing headings.
2. **A running header can add a chapter** (hf column, for example Call of the Wild 14 -> 16,
   The Invisible Man hf gaining a chapter titled `introduction, that a...`). A body line that
   starts with a standalone heading keyword (`introduction`, `epilogue`) at the start of a
   wrapped line passes `CHAPTER_HEADING_RE` in `text.ts`. This is an over-split, the opposite
   of the report.
3. **Roman-numeral-only headings are not detected, in TXT as well** (The Time Machine, Jekyll
   and Hyde, The Awakening: headings are `I.`, `II.`, or a bare title). The Awakening hf PDF
   puts 366,563 of 382,789 characters in one chapter, but the TXT route does the same
   (363,132 of 379,096), so this is a `parseText` limitation, not a PDF one. A user who sees
   "2 chapters, nearly all text in one" on such a book would see it for the TXT too.
4. Calibre/Chromium drop the em-dash subtitle on some headings (`CHAPTER V` instead of
   `CHAPTER V - _Letter..._`). Title only; chapter count unaffected.

## The fix (#6054) and its effect on the library

`normalizePdfText(text, pageStarts?)` (`server/src/parsers/pdf.ts`) runs before `parseText`,
only at extractor version 5 (`MANUSCRIPT_EXTRACTOR_VERSION` 4 -> 5; books pinned to 1-4 re-read
byte-identically). A candidate is a lone-numeral line with a blank line before it and, if a
line follows, one of at least 3 characters. It rewrites an ascending run of candidates to
`Chapter N` when: the run starts at 1 (one run per restart), has at least 3 lines, at least
200 characters between neighbours, a median spacing of at least 3,000 characters (2,000 until fix round 4), and (for
runs of 8 or more) spacing that is not near-constant, unless the run holds numbered sections of
its own. A text that already has 3 keyword-and-number chapter headings (`CHAPTER I.`, `Chapter
One`, `Chapter 3: Title`; the test `parseText` itself splits on, exported from `text.ts` as
`isNumberedChapterHeading`, minus the English divisions above chapters, Part / Book / Act /
Scene) is left alone: `parseText` splits it already, and numbered sections inside its chapters
must not re-split it (the v4-to-v5 regression found in review pass 3, 6 chapters becoming 16 on a
real PDF). The keyword list is `chapter`, `day` and every non-English lexicon keyword, so this
gate is wider than its name: a non-English division (`Часть 1`, `Parte 1`, `Partie 2`, `Teil 3`,
`Libro 1`, `Livre 2`, `Buch 1`) and the French lexicon's `Section 1` also count as chapter
headings. That is conservative (such a book is left as it was, never made worse), and it means an
English book divided by `Section N` is left alone while the same book divided by `Part N` is
rewritten. The first attempt (any ascending run from any start, median spacing
1,200) rewrote two books that were already right, so the final rule is stricter; the stricter
rule is why so few books change. The guards added after PR review are described by the header
comment of `pdf.ts`; in short:

- **Header folios.** `parsePdf` passes the page boundaries (`pageStarts`, derived from
  pdf-parse 2's per-page text lengths). A chain is a running folio, and is rejected, when its
  members (all but the last, whose chapter has no end here) are the first line of at least 60%
  of the pages it spans, from its first member's page to its last's. A page counts when it opens
  with a numeral or holds at least 600 non-space characters, so a plate or blank after each text
  page, even one with a two-sentence caption, leaves a folio a folio. A caption of 600 or more non-space characters
  (about 120 words) does count as a text page: with one after every text page, a header-folio
  book is read as chapters again (a `PART`-headed one, 5 to 16; a titled one, 1 to 16). Chapters of two or more
  pages, openers that sit mid-page and several openers on one page fall short of the share, so
  short chapters are rewritten. Without `pageStarts` (direct callers, unit tests) this check is
  skipped.
- **Chain building.** A chain starts at a lone `1` and goes on with a later numeral one higher,
  reading the numerals between two members as the first one's own sections (1, 2, 3 ...) or as
  strays: up to two other numerals of any value, below or above the next one, are let through
  (a page-top numeral inside a chapter, whatever its value, no longer ends the run). Of two
  numerals that tie as the next member, the one that stands apart from its text (a blank line
  after it) wins, then the earlier. pdf-parse glues an opener to its first line just as it glues
  a page-top stray, so on its output neither stands apart and the tie goes to the earlier one:
  see the first limit below.
  A numeral that could equally be the next section is a member only when a restart at 1 follows
  it, or the chain goes on beyond it and a restart comes later in the text (a restart behind the first
  back-matter heading that follows the first numeral 1 does not count: since fix round 10, and since fix round 11
  a back-matter-shaped line before chapter 1 is no such heading, unless the next non-blank line under it is a numeral 1: fix round 12). Where readings differ,
  the chain that leaves the fewest numerals unexplained wins, then the longer one. Chains are
  taken fewest-unexplained first, earliest first; one overlapping an accepted chain is dropped.
  A chain that opens after another's last opener, within a typical chapter of it, and is shorter,
  at least twice as tightly spaced, or starts within half of its own spacing of that opener, is
  that chapter's own sections and is dropped. The test
  only applies to a chain that opens after the other. A book that restarts
  at 1 per part can get a chain per part, but not always (see the parts limit below). Numbered points or recipe steps whose median spacing is under 3,000 characters (about a page of text)
  are not read as chapters, nor when a heading-shaped line inside one of them cuts the run (the
  median is taken on the whole run, since fix round 9, unless a restart at 1 lies between the heading
  and the run's next member: since fix round 10 short notes grouped behind the heading do not make the
  chapters before it too tight), except when the points hold numbered lists of their own (the last two limits below); longer ones cannot be told from short chapters and are.
- **Known limits.** Shapes that still read wrong, by probe (synthetic books and Chromium-printed
  PDFs, not the library):
  - A stray page-top numeral equal to the next chapter's number, inside the chapter before it,
    takes that chapter's place on pdf-parse output, where openers and strays are both glued to
    their next line (the tie-break on a blank line after the numeral cannot tell them apart).
    The chapter count holds, but the boundary lands on the stray, the real numeral stays in the
    text as a bare line, and the end of the chapter before moves into the next one. Probe: 12
    chapters, a page-top `8` in chapter 7: 12 chapters, one boundary on the stray. Not worse
    than the unrewritten import.
  - A chapter k that has exactly k numbered sections, with section-less chapters after it, is
    read wrong: the sections run on into the openers k+1 ... n. For k = 3, 4, 5 only the k openers
    are kept (12 chapters read as 3, 4 and 5; the run of k+1 ... n restarts at 1 and is as long
    as the one kept, so it is dropped), an under-split that is not worse than the unrewritten
    import's 1. For k = 2 it is n + 1 (12 chapters read as 13). Other chapters with sections are
    fine, and on a mostly section-less generator (20% of chapters with 2 to 4 sections) 191 of 200 books are right.
  - A last chapter with a short opening and as many long numbered sections as the book has
    chapters (a short book, 3 to 6 chapters) is read whole: the sections start right after the
    last opener, so they are taken for its sections. (With more sections than chapters and a back-matter
    heading before the notes behind them the book reads exact since fix round 10 in 178 of 200 seeded books, the other 22 reading n + 1 as before; see the next limit
    for the same shape with no heading.) The same rule leaves a part of a multi-part
    book as bare numerals when it starts right after a part whose last chapter is shorter than
    half a typical one (a 15-sentence last chapter among chapters of 30 to 50 sentences, then 9
    more chapters: 1 chapter, the unrewritten import's count, since chapters that short are
    refused as too tight in the first place). That is an under-split, never worse than the
    unrewritten import; the owner's bar prefers it to the over-split the other way (3, 4 and 5
    chapters read as 6, 8 and 10).
  - Parts that cannot be told from one stitched run: a part's openers 1 to n can be read as the
    sections of the previous part's last chapter followed by its own later openers. Since fix
    round 5 only the first run is kept, plus any later run with a `Part N` / `Book N` / `Volume N`
    line within two lines above its 1 and no Notes / Appendix heading before it. So an untitled
    second part is left as bare numerals whatever its length (fix round 4 kept one with fewer
    members than the runs before it together: untitled parts of 5, 3 and 6 chapters read as 14
    chapters there, and as 5 now), and a titled one is rewritten (on the seeded generators:
    untitled `parts` 0 of 200 exact, down from 17; untitled `partsSections` 0, down from 9; the same
    books with a `Part N` line above each part 56 and 26 of 200 before, 56 and 41 after). A part that
    is missed keeps its numerals as bare lines; the count never goes above the book's own chapters
    and never below the unrewritten import's.
  - **A last chapter whose own numbered sections outnumber the book's chapters, then numbered notes
    with no back-matter heading before them (can be worse than the unrewritten import; measured in fix
    round 10, not fixed; accepted by the owner on 2026-12-20, #6074 is the planned fix).** The notes restart at 1, so the sections n + 1 to k read
    as further openers of the chapter run (a numeral that could be the next section is a member when a
    restart at 1 follows it). Seeded (3 to 6 chapters of 60 to 300 sentences, the last holding n + 1 to
    12 sections of 30 to 100 sentences, then 3 to 20 notes, 200 books): 105 worse than v4, 0 exact, and
    the same at every ref from `1998e177` to this head. With a `Notes`, `Sources` or `Appendix` heading
    before the notes the same book reads exact in 178 of 200 since fix round 10 (177 and 174 under `Sources` and
    `Appendix`; the other 22, whose last chapter has exactly n + 1 sections, read n + 1 as before, none worse than
    v4: the first note follows section n + 1 at once and the "a restart at 1 follows it" branch still counts
    a note behind the heading; corrected in fix round 11, which had said "reads exact"), so the limit is only the
    heading-less one: the heading is what tells the restart apart. A last chapter with those sections and
    no notes after it reads exact (200 of 200).
  - Numbered notes, an appendix or any run after the first: left as bare numerals unless a `Part N`
    divider stands above it outside a Notes / Appendix section (any back-matter heading since fix
    round 6: `Explanatory Notes`, `Sources`, `Endnotes`, `Bibliography`, `Glossary`, `Afterword` ...),
    whatever the number of its members. A run also stops at such a heading since fix round 6, so
    notes numbered 4, 5, 6 are not read on from chapters 1 to 3.
    Fix round 4 kept a single notes run with fewer members than the chapters (n + m chapters,
    against 1 for the unrewritten import), and a running sum of everything kept, so several notes
    runs (notes per chapter, notes then an appendix, notes grouped under `Part` headings) passed
    one after the other and a book with P titled parts and one notes run could be worse than v4 = P
    (fix round 5 seeded families: 136, 37 and 14 of 200 worse before, 0 after). A book of n
    chapters followed by notes is now exact (200 of 200 seeded notes books, 123 before).
  - A numbered introduction before chapter 1 (an `Introduction` with 3 numbered sections, then 10
    chapters): the introduction's sections are the first run, so they are read as `Chapter 1` to
    `Chapter 3` and the 10 real chapters stay bare numerals (fix round 5: 4 chapters, v4 1, truth
    11). Not worse than the unrewritten import, but the labels are wrong. It cannot be told from
    chapters followed by notes longer than the chapters, which the first-run rule must not read.
  - **Back matter that is the book's only numbered run (can be worse than the unrewritten import;
    owner decision 2026-12-19, document and do not fix).** A run stops at a back-matter heading
    and a later run behind one is dropped, but a run that OPENS behind one, with no chapter run
    before it, is the first run and is read: word-titled chapters (no numerals) followed by
    `Notes` or an `Appendix` whose sections are numbered read the sections as `Chapter 1` to `n`
    (truth 3, v4 1, read 7; a real Chromium PDF with three titled chapters and an appendix of six
    numbered sections reads 7). Seeded, 200 books each, worse than v4 at this head and at
    `1998e177` alike: word-titled chapters then notes 32 (16%), then an appendix 31 (15.5%);
    `Part N`-titled sections with unnumbered chapters then numbered notes (v4 reads the parts
    exactly) 198 (99%). It is the mechanism of the 3,000-character limit above (numbered points
    read as chapters); the heading is a signal the code already reads, so a redesign that takes
    chapters from the outline or from heading typography would not need it. Follow-up: #6074.
  - **Word-titled chapters with numbered sections (can be worse than the unrewritten import;
    owner decision 2026-12-19, document and do not fix).** The first run is kept whatever it is, so
    when the chapters have word titles and each restarts its numbered sections at 1, the first
    chapter that has sections supplies the first run and its sections are read as chapters. To be
    worse than v4 the first sectioned chapter needs about twice as many sections as the book has
    chapters (a book of a few long chapters). Seeded (3 to 12 chapters, 0 to 6 page-long sections
    each): 7 of 200 worse than v4 (3.5%; 49 at `32fc5fd1`, before the first-run rule). Follow-up:
    #6074.
  - **Page numbers drawn first on the pages of long chapters, then numbered notes (can be worse than
    the unrewritten import; owner decision 2026-12-19, document and do not fix).** pdf-parse emits a
    running page number drawn first on a page as a lone numeral glued to its text, after the page-join
    blank line, so every continuation page of a chapter offers a numeral candidate. A chapter of four or
    more pages puts three or more of them between its opener and the next one's, which is more than
    `MAX_STRAY_NUMERALS` (2), so the chapter run ends there and never reaches three members. With no
    chapter run, the numbered notes or appendix sections behind a `Notes` heading (about 3,000
    characters or more apart) open after the heading and are never cut by it: they become the book's
    first and only numbered run, which is the back-matter limit above, reached by a book whose
    chapters are numbered. Seeded (the reviewer's `e1` layouts f2 and f3: a page number on every
    continuation page, with and without one above the heading; `Notes` and `Appendix`; 200 books each):
    notes after each chapter 8 worse than v4 (4%), notes folded into a first part 1 (0.5%), the same
    figures at `c1e4ac87` and `3424efb7` (`1998e177`: 10 and 1). Chapters of one page reach the same
    limit another way (the chapter run is refused as a running page number and the notes become the only
    run): 19 of 200 in the seeded one-page layout (21 at `1998e177` and `c1e4ac87`), and 1 of 200 in the
    layout of one or two pages (12 at `1998e177`, 9 at `c1e4ac87`). A real Chromium PDF (a title page, 4
    titled chapters of 4 pages with a page number first on every continuation page, then notes of 8 and
    5 per chapter) reads 9 for truth 4, v4 1; with chapters of 3 pages it reads 5. Raising
    `MAX_STRAY_NUMERALS` to 64 was measured in scratch (f3 notes per chapter 8 worse to 0); dropping
    page-top numerals that track the page index from the stray count was not measured. Neither is
    applied: they widen every run's tolerance, which is a design decision. Follow-up: #6074 (chapters from the
    outline and heading typography), which does not need the numerals.
  - **Numbered points that hold numbered lists, with a heading-shaped line above one of the lists (can be worse than
    the unrewritten import; found by pass 13 and accepted by the owner on 2026-12-20, document and do not fix; #6074 is the
    planned fix; known limit 5).** Fix round 10's freeze (a restart behind the first back-matter-shaped line after the first
    numeral 1 is not counted) stops the restarts of the lists in the points after the line from counting. A later point that
    follows a list whose next number is the point's own number then reads as that list's next item, the run ends early, the
    line cuts it, and the whole-run refusals (near-constant spacing, median under 3,000 characters) do not fire (the uncut
    run's median is over 3,000 characters and it has fewer than 8 members), so the prefix is rewritten. Seeded (`listsfam`,
    400 books a family: 8 to 14 points, every point holds a 2-to-6-item list with chance 0.5, the line stands in point 3 to 7
    above a 2-to-8-item list; books the line makes worse than v4, against the same book without the line): random 30 to 60
    sentences, longest first, random 40 to 56: `12fbf6aa` 0 / 1 / 2, `7baabd07` 26 / 45 / 41, `9cbb008e` and this head 9 / 21 / 41.
    Turning the freeze off gives 2 / 4 / 2 in scratch, but gives back fix round 10's gain on the last-chapter-sections shapes
    (`C0L`, `C1L`), so there is no narrow rule yet.
  - **A numbered point that holds a list of exactly as many items as the point's own number (can be worse than the
    unrewritten import; found by pass 13 and accepted by the owner on 2026-12-20, document and do not fix; #6074 is the
    planned fix; known limit 6).** Point K holds a list 1 to K: point K + 1 then reads as the list's next item (no restart
    follows the list), the chain stops at K, and K long points (median spacing over 3,000 characters) pass on their own. No
    heading-shaped line is needed, and it is not a residue of fix round 11's V2′ (the book `P12-points-list-Sources`
    reads 5 at `3424efb7`, `12fbf6aa`, `7baabd07`, `9cbb008e` and this head). Paired probe (`resid2`; 8 to 14 points, point K
    (3 to 7) holds a list of K two-sentence items; control: the same book with K + 1 items, which reads 1; books worse than v4
    with K items and not with K + 1, 400 per family): random 30 to 60 sentences 74, longest first 183, random 20 to 60 50,
    random 40 to 56 269, longest first with four-sentence items 114. The same at `12fbf6aa`, `7baabd07`, `9cbb008e` and this
    head, and, for the first two families, at `1998e177`, `c1e4ac87`, `b36f8f9f` and `3424efb7` (v4 reads 1 in these books by
    construction, so it is the baseline). One fix was tried in scratch and rejected: read a numeral as the next section only
    when at least 200 characters follow the previous one. It brought two-sentence-item probes to 1 / 0 / 1 / 0, left the
    four-sentence one at 114, and cost `e3s` (books the line makes worse than v4 from 1 / 0 / 0 to 6 / 17 / 7) and `S1` (3 more worse than v4 under `Sources`, 2 more under `Appendix`); these are the pass-13 reviewer's scratch figures, not re-run.
  - A numbered preface or other tight numbered run before the chapters (a preface of 3 or 4
    numbered points, each under a page, each opening a page, then 5 to 20 numbered chapters)
    leaves the whole book unrewritten, because a run too tight to be chapters still counts as the
    book's first run and blocks what follows it. Seeded: 7 of 200 exact (199 at `32fc5fd1`), 0 worse
    than v4: an under-split, never worse than not rewriting.
  - A short book, with chapters under 3,000 characters apart (about a page of text): too tight to
    be read as chapters, so nothing is rewritten, and nothing inside it or after it is either: a
    last or middle chapter's long numbered sections, and notes of almost twice as many members as
    the chapters (or fewer, when they open right after the last one), would be the book's only
    run. Such a book imports as the unrewritten import reads it. A `Part N` divider above a run
    lifts this.
  - A numbered list whose points are 3,000 characters or more apart (about a page of text) is
    read as chapters: a point that long cannot be told from a short chapter. Below that it is left
    alone (the seeded numbered-list family: 28 of 200 worse before fix round 4, 0 after).

The library sweep below was run at head `31f3936299470a9755ec754e55fff7d414df10a1`
(`6046-library-sweep.mjs`, extractor version 5), before the review-pass-3 fix round (see the
fix-round section at the end for the re-run) against the same 84 PDFs as the baseline, and
replaces the figures taken on the first shipped rule.

Library sweep, 84 PDFs (83 parsed, 1 unreadable before and after; 81 with a sibling EPUB):

| Measure | Before | After |
| --- | ---: | ---: |
| PDF chapter count equals the EPUB's | 14 | 14 |
| within +-1 of the EPUB's | 23 | 23 |
| EPUB has 3+ chapters and PDF has at most half | 36 | 33 |
| largest PDF chapter holds over 50% of the text | 36 | 34 |
| PDF parsed to a single chapter | 18 | 18 |

Only 3 books change at all (the same 3 as on the first shipped rule, so the page-share folio
guard rejects none of them); 64 books are wrong by the EPUB's count and stay exactly as wrong.
Book #56, the one that moved closest to its EPUB, now parses to 102 chapters instead of 138
(138 was measured on the first shipped rule; the later rule changes cut it, and I did not
diagnose which numerals dropped out), against the EPUB's 198. It has about 200 chapters, the
short-chapter shape the earlier folio guard could have rejected, and the page-share guard at
this head does not reject it.

| Book | PDF before | PDF after | EPUB | Reading |
| --- | ---: | ---: | ---: | --- |
| #56 | 8 | 102 | 198 | closer to the EPUB |
| #46 | 2 | 39 | 8 | **further from the EPUB** |
| #47 | 4 | 46 | 8 | **further from the EPUB** |

#46 and #47 are the finding the brief asks to be decided. Each carries about 40 numerals, each
on its own line after a blank line and before a body line, spaced 12,000 to 35,000 characters
apart (long sections, not pages). The EPUB has 8 entries, which looks like a part- or
file-level split, so the new PDF count is plausibly the book's real numbered sections and the
EPUB a coarse reference; the sweep alone cannot tell.

**Resolved (owner decision 2026-12-18): accepted.** The EPUB's text, not its table of contents,
was checked. #46 and #47 have the same sibling EPUB (one book, two PDFs). Its raw HTML carries
38 elements whose whole text is a bare numeral: a rising 1 to 37 plus one stray value, spread
over 9 HTML files, and its parsed text still holds 30 of those numeral lines. So the EPUB text
has roughly the same numbered sections (about 37) as the new PDF counts (39 and 46), and its 8
entries are a coarse part/file split. Both books are recorded as "EPUB TOC coarser than its
text": the new PDF count is right and these two are not regressions. (#47's 46 is above the
EPUB's 37, so a few of its numerals may be extra splits; not pursued.)

The other class A books are not fixed: their numerals are not preceded by a blank line, or
sit in runs that start above 1, or are mixed with page numbers, so the guards (correctly)
reject them. Outline splitting or a smarter page-number test is the next design question;
it is out of scope here.

## Review-pass-3 fix round: library re-run

Re-run of `6046-library-sweep.mjs` at the fix-round head, same 84 PDFs, against the baseline
(unchanged v4 parser). Three books change; the other 81 are identical to before. #56 moves from
8 to 92 chapters against the EPUB's 198 (closer); #46 and #47 are the two already accepted above
(EPUB text checked, owner decision 2026-12-18), unchanged at 39 and 46. No other book moves
further from its EPUB count than at v4. The fix round's first gate counted `Book N` / `Part N`
lines as chapter headings and so also blocked #56; the gate now ignores those divisions.

## Not changed by #6053

#6053 changed no source file other than the test, fixture and scripts.

## Review-pass-4 fix round: library re-run

Pass 4 found two regressions against the pass-3 head in the chain rewrite, both fixed here: a
stray page-top numeral other than `1` stopped the opener run (the scan ended at any numeral below
the next one), and the acceptance step dropped every run lying before an accepted run (its
"right after" test had no direction, and runs are taken cheapest first, so a later part usually
went first). The scan now counts any stray numeral against the same budget, the sections test
applies only to a run that opens after the other and is applied both ways, and the "right after
it" clause is gone (it dropped a part that follows a short chapter).

`6046-library-sweep.mjs` was re-run on the same 84 PDFs. The result is identical to the
review-pass-3 round, book by book: only #46, #47 and #56 change from the baseline, and no book
moves further from its EPUB count than at the previous head. #56 is at 92 chapters against the
EPUB's 198 (it was 102 at `31f3936299470a9755ec754e55fff7d414df10a1`; which numerals dropped out
between the two has still not been diagnosed). Aggregates, before / after: PDF count equals the
EPUB's 14 / 14, within +-1 of it 23 / 23, EPUB has 3 or more chapters and PDF at most half 36 /
34, largest chapter over 50% of the text 36 / 34, single chapter 18 / 18.

## Review-pass-5 fix round

Pass 5 found that deleting the "right after it" clause (pass 4) brought back an over-split worse
than the unrewritten import: a short book whose last chapter opens briefly and then holds as many
long numbered sections as the book has chapters had every section rewritten as a chapter (3, 4
and 5 chapters read as 6, 8 and 10; 62 of 300 seeded books worse than v4). The clause is back,
with a direction: a run that opens after another's last opener, within half of its own spacing of
it, is that chapter's sections. The 300-book seeded family (3 to 15 chapters of 60 to 300
sentences, the last a 3 to 30 sentence opening plus 2 to n + 1 sections of 40 to 200) is now 300
of 300 exact and 0 worse than v4; the 200-book `lastSectioned` family is 200 of 200 and 0 worse.

The trade is an under-split: a part of a multi-part book that starts right after a part whose last
chapter is shorter than half a typical one is left as bare numerals (the 15-sentence case of the
7 + 9 chapters test now gives 7 chapters, not 16). Every part is rewritten in 13 of 100 books on
the unit test's generator, 20 of 200 on the `partsSections` family; none is worse than v4.
The release note, the PR body and the limits above no longer say that every part is rewritten,
or that a stray of every value is skipped: on pdf-parse output a stray equal to the next
chapter's number takes that chapter's place (the opener and the stray are both glued to their
next line, so the blank-line tie-break only discriminates on text that keeps it).

`6046-library-sweep.mjs` was re-run on the same 84 PDFs after this round. The result is identical
to the review-pass-3 and pass-4 rounds, book by book: only #46, #47 and #56 change from the
baseline (#46 and #47 are the accepted ones; #56 is at 92 against the EPUB's 198, up from 8), and
no other book moves from its baseline count. Aggregates, before / after: PDF count equals the
EPUB's 14 / 14, within +-1 of it 23 / 23, EPUB has 3 or more chapters and PDF at most half 36 /
34, largest chapter over 50% of the text 36 / 34, single chapter 18 / 18.

## Fix round 4 (PR #6061, after review pass 5)

Pass 5 left two seeded families worse than the unrewritten import (v4): numbered notes after the
last chapter (27 of 200 books) and books made of long numbered points or recipe steps (28 of 200).
Owner decision 2026-12-19: another fix round, gating where the evidence is ambiguous, with the bar
that no book imports further from its true chapter count than v4. Two gates, both stated in the
`pdf.ts` header:

1. **Trailing runs.** Of the runs taken, in text order, a later one is kept only when it has fewer
   members than the runs kept before it have together, or when a `Part N` / `Book N` / `Volume N`
   line stands within two lines above its 1. With m notes after n chapters the count is n + m
   against a truth of n and a v4 of 1, so m >= n is worse than v4; the rule keeps m < n. The divider
   exemption keeps titled parts. It does not tell untitled parts from notes, so an untitled part as
   long as the one before is now left as bare numerals (the trade-off below).
2. **Point sizing.** `MIN_MEDIAN_GAP` goes from 2,000 to 3,000 characters. The numbered-list family
   draws points of 10 to 40 sentences (at most about 2,700 characters), so a median under 3,000
   reads as list items. This is a size threshold, not structure: a numbered point of a page or
   more is still taken for a short chapter. The unit-test fixtures that sat between 2,000 and
   3,000 characters were enlarged (a first try at 4,000 broke far more of them and book #56 fell
   from 92 chapters to 48).

Harness: the pass-5 seeded families (`fam.mts`, 200 books each, layout R, with `pageStarts` now
passed to `folioPaged` so the folio check runs) and `last2.mts` (300 books); before = head
`c4e1442b`. `partsTitled` and `partsSectionsTitled` are new: the same books as `parts` and
`partsSections` with a `Part N` / `PART ONE` line above each part.

| Family | Exact before | Exact after | Worse than v4 before | Worse than v4 after |
| --- | ---: | ---: | ---: | ---: |
| plain | 200 | 200 | 0 | 0 |
| stray1 | 185 | 185 | 0 | 0 |
| stray2 | 169 | 169 | 0 | 0 |
| parts (untitled) | 56 | 17 | 0 | 0 |
| partsSections (untitled) | 20 | 9 | 0 | 0 |
| partsTitled | 56 | 56 | 0 | 0 |
| partsSectionsTitled | 26 | 26 | 0 | 0 |
| sections | 194 | 194 | 0 | 0 |
| lastSectioned | 200 | 200 | 0 | 0 |
| straySections | 175 | 175 | 0 | 0 |
| folioPaged (truth 1) | 0 | 0 | 0 | 0 |
| numberedList (truth 1) | 0 | 0 | 28 | **0** |
| notes | 99 | 127 | 27 | **0** |
| last2 (300 books) | 300 | 300 | 0 | 0 |

The cost, stated plainly: an untitled multi-part book now gets its first part only, where it used to
get every part in about 1 book of 4 (parts) or 1 of 10 (partsSections). Nothing is worse than v4. The
cheap signal that raises it again is a part title above each part, which the new gate reads; no signal
we have tells an untitled part from numbered notes, so no gate that stops the notes keeps the part.

Library re-run (`6046-library-sweep.mjs`, same 84 PDFs, saved as `after-fixround4`): only #46, #47 and #56 change from the baseline (#46 and #47 are the
accepted ones; #56 at 92 against the EPUB's 198, up from 8); no other book moves. No book is further
from its EPUB's count than at v4 except the accepted #46 and #47. Aggregates, before / after: PDF count
equals the EPUB's 14 / 14, within +-1 of it 23 / 23, EPUB has 3 or more chapters and PDF at most half
36 / 34, largest chapter over 50% of the text 36 / 34, single chapter 18 / 18.

## Fix round 5 (PR #6061, after review pass 6)

Pass 6 found two shapes still worse than the unrewritten import (v4) and three guards that no test
pinned. Same bar as fix round 4 (owner, 2026-12-19): no book imports further from its true chapter
count than v4, and where a fix trades untitled-multi-part completeness for that, the
no-worse-than-v4 side wins.

1. **Back matter of more than one run.** Fix round 4 compared a trailing run with the SUM of
   everything kept, so after one notes run was kept a second (and a third) passed, and the `Part N`
   divider exemption also applied to notes grouped under `Part One` / `Part Two` inside a Notes
   section. Pass 6 measured it: notes per chapter 136 of 200 worse, notes then an appendix 37,
   notes under `Part` headings 14, titled parts then one notes run 1. No running-sum or
   first-run-size bound fixes it: whichever of two untitled runs is the wrong one (the first, an
   introduction's sections, or the second, notes), keeping both is further from the truth than v4
   in one of the two readings (the seeded `introSections` families, 1 and 5 of 200 worse before). So
   the rule is now the strict one: of the runs taken, only the FIRST is kept, plus a later run with
   a `Part N` / `Book N` / `Volume N` line within two lines above its 1 and no Notes / Appendix /
   Endnotes / Bibliography / ... heading between the first run and it.
2. **A short book's refused run now stays in force.** The 3,000-character gap gate (round 4)
   refused a run of short chapters, and a refused run then blocked nothing, so a last chapter's
   long numbered sections became the book's only run (75 of 200 seeded short books worse; two real
   Chromium PDFs: 3 chapters + 5 sections read as 6, 4 + 7 as 8, v4 1). A run refused ONLY for
   being too tight (and not a running folio) is kept in a list, and in the final pass a run is
   dropped when it lies between two of its openers, opens as its last chapter's sections
   (`isSectionsOf`), or has no divider and `members + 1 >= 2 x` the refused run's members (a run
   with fewer members, read alone, is not worse than v4; one with that many or more is). A
   `Part N` divider lifts the last two.
3. **The old splice is gone.** "A run taken earlier is given up when a later one holds it as its
   sections" no longer changes any output once only the first run is kept (a section run always
   opens after its openers, so it is never the first), and mutating it out left all 104 tests
   green. Removing it also raised `partsSectionsTitled` from 26 to 41 of 200 exact (the splice was
   hiding a part's real run in 15 books), 0 worse than v4 either way.
4. **Tests restored for the three guards the 3,000 gate had been hiding** (heading gate, folio check,
   column guard): their fixtures now clear 3,000 characters (scenes of 60 sentences, pages of 3,200 to
   3,500, 60 sentences of body), so the guard, not the gap gate, refuses the run. Each goes red with
   its check off (3, 2 and 1 cases) and green on.
5. **New tests:** several back-matter runs (notes per chapter, notes then an appendix, notes under
   `Part` headings in a titled book, parts plus one notes run, three untitled parts), the short book
   (last chapter's sections, a middle chapter's sections, notes, 100 seeded books, a Part divider),
   the round-3 "starts right after" clause with titled 3 + 3 parts whose last chapter has 5 sections,
   the two-line divider window, and a numbered introduction.
6. **Numbered introduction** (`Introduction`, 3 numbered sections, then 10 chapters; truth 11, v4 1):
   head 4 before and after, read as `Chapter 1` to `3` with the 10 real chapters left bare. No
   cheap fix keeps it inside the bar: reading the longer run instead would read notes longer than the
   chapters (notes of 2n + 2 after n chapters). Recorded as a known limit.

Stale text corrected in the same round: the known-limits entries for a chapter with k sections
(n + k was wrong at head: 3, 4, 5 for k = 3, 4, 5) and for the 15-sentence last chapter (1, not 7), the
mixed numbering of the earlier sections below (the sections are "Review-pass-3/4/5 fix round" and "Fix
round 4"; read the 4th as pass 5's), the three wordings of the page threshold (now "3,000 characters,
about a page of text" in `pdf.ts`, the unit test and here), and the PR body's mutation counts.

Harness: the reviewer's `fam6.mts` (notes per chapter, notes then appendix, parts then notes, short
chapters with long sections or notes, introductions), `notes2.mts`, `partnotes.mts`, `div.mts` (16
Part-divider formats), `intro.mts`, the `T5-*` Chromium PDFs, and my `fam.mts` (200 books per
family, layout R) and `last2.mts` (300 books). Before = `32fc5fd1`, after = this head. 200 books per
family. "Worse" is further from the true count than v4.

| Family | Worse before | Worse after | Exact before | Exact after |
| --- | ---: | ---: | ---: | ---: |
| plain | 0 | 0 | 200 | 200 |
| stray1 | 0 | 0 | 185 | 185 |
| stray2 | 0 | 0 | 169 | 169 |
| parts (untitled) | 0 | 0 | 17 | 0 |
| partsSections (untitled) | 0 | 0 | 9 | 0 |
| partsTitled | 0 | 0 | 56 | 56 |
| partsSectionsTitled | 0 | 0 | 26 | 41 |
| sections | 0 | 0 | 194 | 194 |
| lastSectioned | 0 | 0 | 200 | 200 |
| straySections | 0 | 0 | 175 | 175 |
| folioPaged (truth 1) | 0 | 0 | 0 | 0 |
| numberedList (truth 1) | 0 | 0 | 0 | 0 |
| notes (one run) | 0 | 0 | 127 | 199 |
| last2 (300 books) | 0 | 0 | 300 | 300 |
| notesBaseline (fam6) | 0 | 0 | 123 | 200 |
| **notesPerChapter** | **136** | **0** | 2 | 200 |
| **notesThenAppendix** | **37** | **0** | 27 | 199 |
| **partsTitledNotes** | **1** | **0** | 27 | 34 |
| **notesByPartTitled** (partnotes) | **14** | **0** | 6 | 9 |
| **shortChLastLongSec** | **75** | **0** | 15 | 0 |
| **shortChMidLongSec** | **55** | **0** | 11 | 0 |
| **shortChLongNotes** | **71** | **0** | 15 | 13 |
| **introSections** | **1** | **0** | 12 | 12 |
| **introSectionsNoHeading** | **5** | **0** | 11 | 11 |
| nearThreshold | 0 | 0 | 132 | 132 |
| secondPartLonger | 0 | 0 | 0 | 0 |
| `div.mts`, 16 divider formats | 0 | 0 | both parts: 166 or 167 of 200 for 8 formats, 0 for the other 8, identical before and after | |
| `notes2.mts`, 6 notes books (truth 6, 10, 8) | 6 of 6 (18, 22, 21 for v4 1) | 0 | 0 of 6 | 6 of 6 |
| `intro.mts` (truth 11, v4 1) | 0 (4) | 0 (4) | 0 | 0 |
| `T5-*` short-chapter PDFs, truth 3, 3, 4, last chapter with 4, 5, 7 sections (v4 1) | 2 of 3 (read as 6 and 8; the third, 5, ties v4) | 0 (1, 1, 1) | 0 | 0 |
| `T5-6` per-chapter notes PDF (truth 6, v4 1) | 1 (18) | 0 (6) | 0 | 1 |

The cost, stated plainly: an untitled multi-part book now gets its first part only (parts 17 of 200
exact, down to 0; untitled 5 + 3 + 6 chapters, 14 in fix round 4 and 8 under the first-run-size bound
the review suggested, is 5), and a short book is left as v4 reads it (exact 15, 11 and 15 of 200 in
the three short-book families before, 0, 0 and 13 after). Nothing is worse than v4. A `Part N` divider above a part is the one cheap signal that brings it back.

Mutations (each against `pdf-normalize.test.ts`, 104 cases, 105 for the refused-run divider one, which
needed a case added; red counts): first-run rule off 13,
divider exemption off 11, Notes-heading check off 1, `MIN_MEDIAN_GAP` back to 2,000 8, refused run not
recorded 6, inside-one-gap off 1, sections-of-refused off 1, later-run clause off 1, its off-by-one 1,
refused-run divider exemption off 1, "starts right after" clause off 2, "opens after" condition off 4,
two-line divider window to one 1, heading gate off 3, folio check off 2, column guard off 1. Heading
gate, folio check and column guard off leave the slow `pdf-real.test.ts` at 5 of 5 green, as before:
the real-PDF cases never carried those guards; the unit cases do.

Library re-run (`6046-library-sweep.mjs`, same 84 PDFs, saved as `after-fixround5`): only #46, #47
and #56 change from the baseline. #46 and #47 are the accepted ones (39 and 46, unchanged). **#56 is at
52 against the EPUB's 198 (v4 8, fix round 4 92).** It has two untitled runs of 44 and 40 chapters;
the first is kept and the second, with no divider, is left bare. No book is further from its EPUB's
count than v4 except #46 and #47. Aggregates, before / after: PDF count equals the EPUB's 14 / 14,
within +-1 of it 23 / 23, EPUB has 3 or more chapters and PDF at most half 36 / 34, largest chapter
over 50% of the text 36 / 34, single chapter 18 / 18.

**Owner call surfaced:** the strict first-run rule is what puts the `introSections` families and the
notes shapes at 0 worse than v4, and it costs #56's second run (40 chapters). Allowing a later
untitled run with fewer members than the first (the pass-6 suggestion; it would keep #56's 40 and the
5 + 3 + 6 parts at 8) brings back 1 and 5 books of 200 in `introSections` / `introSectionsNoHeading`
that are worse than v4 (and a notes run shorter than the chapters read as n + m).

## Fix round 6 (PR #6061, after review pass 7)

Pass 7 found back matter still rewritten as chapters by three routes the round-5 check did not
reach, one more shape (word-titled chapters with numbered sections), three branches no test pinned
and two stale or missing lines in Known limits. Same bar as the earlier rounds (owner, 2026-12-19):
no book imports further from its true chapter count than v4. Owner decisions, final:

1. **Route 1 fixed: a Notes heading the list did not name.** The back-matter heading is now
   recognised by its shape, not by its first word: a short line (50 characters, 7 words, no
   sentence punctuation) that either starts with `notes`, `endnotes`, `end notes`, `footnotes`,
   `appendix`, `appendices`, `bibliography`, `references`, `glossary`, `sources` or `afterword`
   (after an optional `A` / `An`: `A Note on Sources`) or ends in `Notes` (`Explanatory Notes`,
   `Source Notes`, `Chapter Notes`, `Translator's Notes`), with every word but the small ones
   (`of`, `on`, `and` ...) capitalised, so `He kept careful notes`, `Sources of income were
   scarce` and a lower-case `notes on the way` are not headings. (The capital-letter rule is gone
   again in fix round 7: it dropped sentence-case headings that `1998e177` recognised.)
2. **Route 2 fixed: the first run stops at a back-matter heading.** A run member after a
   back-matter heading that lies between its members is not a chapter: the run is cut before it
   (a run left with fewer than 3 members is dropped). This is also why the notes of 4, 5, 6 can no
   longer be read on from chapters 1 to 3, which had hidden the second part's run inside the first.
   A heading before the run's first member (a front-matter `Glossary`) cuts nothing.
3. **Documented, not fixed (owner): route 3**, back matter that is the book's only numbered run,
   and **pass-7 finding 2**, word-titled chapters with numbered sections. Both are in Known limits
   above with their measured rates, and the redesign that would remove them (chapters from the
   outline and heading typography instead of from numerals alone) is #6074.
4. **Pass-7 minor items:** the titled-parts test comment no longer claims the "starts right after"
   clause (the 7 + 9 and short-book cases pin it: 3 red); the three unpinned branches now have
   tests (the folio exclusion from the refused list, the back-matter scan start, every heading
   alternative); the stale "19 chapters" limit now reads 15; the tight-run under-split (a numbered
   preface of tight points before the chapters) is in Known limits.

**What it costs.** A chapter whose own title is a back-matter word, in the middle of the chapters
(a chapter called `Sources` or `Glossary` between chapters 2 and 3), ended the run there: the
chapters after it kept their bare numerals. (Pass 8 found this was NOT only an under-split: when the
title sat in chapter 1 or 2 the run was left with one or two members and dropped, and the numbered
notes or appendix behind a real heading became the book's chapters, truth 4, v4 1, read 8. Fixed in
fix round 7 below; this paragraph is left as it was written, with that correction.)

**Harness.** The reviewer's `repro.mts`, `fam7.mts`, `partnotes7.mts`, `stitch7.mts` and the
`R7-*` Chromium PDFs; my own earlier harnesses (`fam.mts`, `last2.mts`, `fam6.mts`, `notes2.mts`,
`partnotes.mts`, `div.mts`, `intro.mts`, `limits.mts`, `misc.mts`, both layouts) re-run with
before = `1998e177` and after = this head; and `fam8.mts`, which runs the route-1 and route-2
shapes under 18 phrasings (the owner's list, plus `Notes`, `NOTES`, `Notes and Sources`, `End
Notes`, `Footnotes` and `References`). 200 books per family, layout R unless
marked; "worse" is further from the true count than v4.

| Family | Worse before | Worse after | Exact before | Exact after |
| --- | ---: | ---: | ---: | ---: |
| plain, stray1, stray2, sections, lastSectioned, straySections, notes, last2 (300), numberedList, folioPaged | 0 | 0 | unchanged | unchanged |
| parts, partsSections (untitled) | 0 | 0 | 0, 0 | 0, 0 |
| partsTitled, partsSectionsTitled | 0 | 0 | 56, 41 | 56, 41 |
| fam6: notesBaseline, notesPerChapter, notesThenAppendix, partsTitledNotes | 0 | 0 | 200, 200, 199, 34 | 200, 200, 199, 34 |
| fam6: shortChLastLongSec, shortChMidLongSec, shortChLongNotes | 0 | 0 | 0, 0, 13 | 0, 0, 13 |
| fam6: introSections, introSectionsNoHeading, nearThreshold, secondPartLonger | 0 | 0 | 12, 11, 132, 0 | 12, 11, 132, 0 |
| **notesByPartTitled** (`Explanatory Notes`) | **17** | **0** | 19 | 14 |
| **notesByPartTitled** (`Source Notes`, `Chapter Notes`) | **9, 9** | **0, 0** | 15, 15 | 16, 11 |
| **notesByPartTitled** (`A Note on Sources`, `Translator's Notes`, `Sources`) | **17, 12, 7** | **0, 0, 0** | 19, 10, 13 | 14, 12, 12 |
| notesByPartTitled (`Notes`, `NOTES`, `Endnotes`, `Notes and Sources`) | 0 | 0 | 12, 12, 10, 18 | 10, 10, 9, 14 |
| **stitchPartNotes** (`Notes`, `Explanatory Notes`) | **13, 62** | **0, 0** | 32, 9 | 36, 53 |
| **fam8 r1** notes under Part headings, 18 phrasings | **79 in all (up to 15)** | **0 in all** | 10 to 20 | 10 to 20 |
| **fam8 r2a** first run stitched into notes, parts, 18 phrasings | **634 in all (up to 77)** | **0 in all** | | |
| **fam8 r2b** first run stitched into per-chapter notes, 18 phrasings | **2,339 in all (up to 173)** | **0 in all** | 5 to 14 (0 for `Afterword`) | 200 (0 for `Afterword`) |
| `div.mts`, 16 divider formats, both layouts | 0 | 0 | identical before and after (166 or 167 of 200 for 8 formats, 0 for the other 8) | |
| `notes2.mts`, `intro.mts`, `limits.mts`, `misc.mts` | 0 | 0 | identical | identical |
| **Documented limits** (unchanged, not fixed): word-titled chapters then notes / then an appendix | 32 / 31 | 32 / 31 | 17 / 24 | 17 / 24 |
| `Part N`-titled sections with unnumbered chapters, then notes | 198 | 198 | 2 | 2 |
| word-titled chapters with numbered sections | 7 | 7 | 35 | 35 |
| numbered preface of tight points, then chapters (a limit; 0 worse than v4) | 0 | 0 | 7 | 7 |

The exact counts for the notes-under-`Part`-headings families move by a few books in either
direction while the number worse than v4 falls to 0, and the cause is the importer, not the run:
`parseText` itself splits a `Part One` / `Part Two` line (and an `Afterword`) into a chapter, so a
book whose notes sit under `Part` headings reads a chapter or two more than the rewritten openers.
Counting the `Chapter N` lines the rewrite itself writes, which is the number this change controls,
the first run is exact in more books and never longer than the book: of 200 books with `Notes`
under `Part` headings, 27 / 43 before / after (`Explanatory Notes` 17 / 42, `Translator's Notes`
7 / 42), and the books with more `Chapter N` lines than chapters, 11 to 128 per heading over the 10
headings, fall to 0 in every one.

Mutations (each against `pdf-normalize.test.ts`, now 162 cases; the file and `pdf.ts` are
byte-identical before and after the battery, which builds each mutant in a scratch copy). Red
cases: first-run rule off 64, divider exemption off 47, heading check off 35, `MIN_MEDIAN_GAP` back
to 2,000 9, refused run not recorded 7, inside-one-gap off 1, sections-of-refused off 2, later-run
clause off 1 (and its off-by-one 1), refused-run divider exemption off 1, "starts right after"
clause off 3, "opens after" condition off 4, two-line divider window to one 1, heading gate off 3,
folio check off 2, column guard off 1. New this round: the folio exclusion from the refused list
off 1, the back-matter scan from the top of the text 1, the leading word list reduced to `notes`
31, the run no longer cut at the heading 35 (cut scanning from the top 1; the below-3-members drop
off 1), the `Notes` tail off 12, the `A` / `An` prefix off 3, the capital-letters check off 1, the
small-words list off 3, the 7-word limit off 1, the 50-character limit off 1, the sentence
punctuation check off 1, and each leading alternative removed in turn (`notes`, `endnotes`, `end
notes`, `footnotes`, `appendix`, `appendices`, `bibliography`, `references`, `glossary`,
`afterword` 3 each, `sources` 4). Every one is red and the unmutated file is green.

Real Chromium PDFs (read with the real `parsePdf`; truth, v4, before / after):

| PDF | Truth | v4 | Before | After |
| --- | ---: | ---: | ---: | ---: |
| `R7-a`, 2 parts of 4 chapters, `Explanatory Notes` by part (5.5 x 8.5 in, one note a page) | 8 | 4 | 12 | 10 |
| `R7-a` control, the same under `Notes` | 8 | 4 | 8 | 10 |
| `R7-a8`, notes of 8 per part, `Explanatory Notes` and `Notes` | 8 | 4 | 11 | 10, 10 |
| `R7-a10`, notes of 10 per part, `Explanatory Notes` and `Notes` | 8 | 4 | 13 | 10, 10 |
| `R7-b`, 3 titled chapters then an `Appendix` of 6 numbered sections (route 3, documented) | 3 | 1 | 7 | 7 |

The 10 in the first five rows is the 8 chapters rewritten correctly plus two chapters `parseText`
makes of the `Part One` / `Part Two` lines inside the notes (v4 reads the same two lines); every
one is nearer the truth than v4, and `R7-b` is the documented limit, not fixed. The `Notes` control
read 8 before only by luck (its first run read on into the notes while the Part lines added the
rest); it reads 10 now, with all 8 real chapters rewritten and none of the notes.

Library re-run (`6046-library-sweep.mjs`, same 84 PDFs, saved as `after-fixround6`): identical to
fix round 5, book by book. Only #46, #47 and #56 change from the baseline (#46 and #47 are the
accepted ones, 39 and 46; **#56 is at 52 against the EPUB's 198**, v4 8). No book is further from
its EPUB's count than v4 except #46 and #47. Aggregates, before / after: PDF count equals the EPUB's
14 / 14, within +-1 of it 23 / 23, EPUB has 3 or more chapters and PDF at most half 36 / 34,
largest chapter over 50% of the text 36 / 34, single chapter 18 / 18.

Corrected in the same round: the claims that notes and appendices "are never rewritten" and that
they "can no longer double or inflate the count" (in the release note and the PR body) overstated
it. They hold for notes that come after numbered chapters and under a recognised heading; they do
not for back matter that is the book's only numbered run (Known limits above, #6074).

## Fix round 7 (PR #6061, after review pass 8)

Pass 8 found two regressions this PR's own matcher and cut introduced: an ordinary line in chapter 1
or 2 that reads as a back-matter heading dropped the chapter run and handed the chapters to the
numbered back matter (truth 4, v4 1, read 8), and the capital-letter rule dropped sentence-case
headings that `1998e177` recognised. Same bar as the earlier rounds (owner, 2026-12-19): no book
imports further from its true chapter count than v4, apart from the two documented limits. Owner
ruling: apply the reviewer's measured fix, nothing broader.

1. **Finding 1: a cut mostly under-splits** (fix round 8 corrects "can only under-split": a cut lifted the near-constant-spacing refusal, and the exemption below hid a heading under a running folio). When a back-matter heading cuts a run, the start of
   the run it cut is recorded (`cutRunStart`), and no run that opens past it can be the book's
   first. A cut run that is dropped (one or two members left) therefore still blocks what follows:
   the notes or appendix behind a real heading, or a chapter's own sections, no longer stand in for
   chapters it erased. The reviewer's first direction recorded the line of the heading; recording
   the start of the cut run instead closes the two books the line version left (chapter 1's own
   numbered sections opening before a heading-shaped line in chapter 2's body: truth 3, v4 1, read 6
   or 7), and nothing else moves.
2. **The title line under a numeral is that chapter's title, not a heading.** The recorded cut alone
   leaves a book with a chapter titled `Field Notes` or `Love Notes` read as one chapter (v4's
   count) where `1998e177` read all four, and the owner's bar says those PDFs must read 4. So the
   reviewer's second direction is taken as well, narrowly: a heading-shaped line that is the first
   non-blank line under a numeral line is not a back-matter heading (back matter comes after body
   text; fix round 8 narrows this to a numeral that belongs to a run, because a running folio drawn first on a page is a numeral candidate too and `16`, then `Notes` is a real heading, not a title; the narrowing first named the run being cut and fix round 9 names any run). It applies to the cut and to the divider scan alike.
3. **Finding 2: the matcher is generous again.** The capital-letter rule and the small-words list
   are gone. A back-matter heading is a short line (50 characters, 7 words, no `.`, `!` or `?`)
   that starts with a notes word (after an optional `A` / `An`) or ends in `notes`, in any case:
   `Notes and references`, `Notes on sources`, `Notes on the text`, `Notes and further reading`,
   `Appendix: tables`, `Notes or Sources`, `Explanatory notes`, `A note on sources`, `Translator's
   notes`. The two prose guards stay and each is pinned (length, sentence punctuation); a sentence
   that starts or ends with a notes word and carries no full stop is now a heading; the cut makes that
   an under-split in most books (fix round 8: not in a run of near-constant spacing, which it used to unlock).
4. **Minor items.** `RELEASE_NOTES.md` now names both documented limits. The PR body declares the
   `docs/BACKLOG.md` sync (`c1e4ac87`, fs-81 / #5958: generator output, no hand edit). The stale
   "last chapter's long opening" bullet is removed from Known limits (its example reads 15, the true
   count, at both heads; `limits.mts` re-run confirms). The false "only an under-split" claims (the
   fix-round-6 "What it costs" paragraph above, `release-notes-next.md` and the PR body) are
   corrected.

**Harness.** Every earlier harness re-run (`p6`, `p6r`, `p7r`, `p8` and the reviewer's pass-8 files
`fam6/7/8`, `fh`, `partnotes8`, `stitch8`, `lines`, `limits`, `repro`, `intro`, `notes2`) with
before = `1998e177` and `c1e4ac87` (two runs, the comparator in the "prev" slot) and after = this
head; plus `fhb.mts`, my own body-line twin of the reviewer's `fh.mts` (the same line, as its own
paragraph in the middle of a chapter's body instead of the chapter's title). 200 books per family,
layout R unless marked; "worse" is further from the true count than v4.

| Family | Worse: `1998e177` | Worse: `c1e4ac87` | Worse: head | Exact: head |
| --- | ---: | ---: | ---: | ---: |
| **fh early, title on chapter 1 or 2**: chapters then long notes / mixed notes / appendix / per-chapter notes / numbered sections | 0 / 0 / 0 / 3 / 0 | **33 / 28 / 23 / 9 / 7** | **0 / 0 / 0 / 0 / 0** | 200 / 200 / 200 / 200 / 198 |
| fh early, parts then notes | 0 | 0 | 0 | 37 |
| fh late (title on chapter 3 or later), all 7 shapes | 0 to 3 | 0 | 0 | 199 or 200 (parts 40) |
| fh none (no such title), all 7 shapes | 0 to 4 | 0 | 0 | unchanged |
| **fhb early, the line in the body of chapter 1 or 2**, 7 shapes | not measured | 0 / 33 / 28 / 23 / 9 / 7 / 21 | **0 in all** (the numbered-sections shape left 2 when the heading's own line was recorded instead) | 0 (the book is left unread: an under-split) |
| fhb late and none, 7 shapes each | | 0 | 0 | |
| **notesByPartTitled** under `Notes and references`, `Notes on sources`, `Notes on the text`, `Notes and further reading`, `Appendix: tables`, `Notes or Sources` | 0 each | **13, 14, 17, 9, 14, 14** | **0 each** | 12, 13, 14, 18, 13, 13 |
| **notesByPartTitled** under `Explanatory notes`, `A note on sources`, `Translator's notes` | 17, 17, 12 | 17, 17, 12 | **0, 0, 0** | 14, 14, 12 |
| **stitchPartNotes** under the same nine phrasings | 10, 17, 21, 14, 17, 17, 62, 62, 51 | **57, 77, 62, 63, 77, 77, 62, 62, 51** | **0 each** | 44 to 55 |
| notesByPartTitled and stitchPartNotes under `Notes`, `NOTES`, `Explanatory Notes`, `Source Notes`, `Afterword` and the fam8 18 phrasings | as before | 0 | 0 | unchanged from `c1e4ac87` |
| p6, p6r and p7r families (plain, stray, parts, sections, folio, numbered list, notes, `div.mts` 16 dividers both layouts, `intro`, `limits`, `misc`, `last2`) | 0 | 0 | 0 | identical to `c1e4ac87` |
| **Documented limits** (unchanged, not fixed, not worse than `1998e177`): word-titled chapters then notes / then an appendix | 32 / 31 | 32 / 31 | 32 / 31 | 17 / 24 |
| `Part N`-titled sections with unnumbered chapters, then notes | 198 | 198 | 198 | 2 |
| word-titled chapters with numbered sections | 7 | 7 | 7 | 35 |

No family is further from the truth than v4 anywhere outside the three documented-limit rows, and
none is worse than at `1998e177` or `c1e4ac87` in the families measured up to fix round 7. Fix round 8
found this false for two routes pass 8 did not probe (a folio above a heading, a cut numbered-points
run): see below.

Mutations (each against `pdf-normalize.test.ts`, now 203 cases; the file and `pdf.ts` byte-identical
before and after the battery, which builds each mutant in a scratch copy). Red cases this round: the
recorded-cut block off 5, the cut not recorded 5, the cut recorded at the heading's line instead of
the cut run's start 1, the title-under-a-numeral exemption off 9, its blank-line skip off 1, the tail
`notes` rule off 21, the lead word list reduced to `notes` 35, the `A` / `An` prefix off 6, the
tail rule case-sensitive 15, the lead rule case-sensitive 56, the 7-word limit off 1, the 50-character
limit off 1, the sentence-punctuation check off 1, and each leading alternative removed in turn (3
each; `notes` 21, `appendix` 6, `sources` 5). Every earlier mutant of fix rounds 4 to 6 re-run: the
run no longer cut at the heading 58, the cut scanning from the top 1, the below-3-members drop off
6, the first-run rule off 100, the divider exemption off 65 and the rest as before. The unmutated file
is green.

Real Chromium PDFs (read with the real `parsePdf`; truth, v4, `1998e177`, `c1e4ac87`, after):

| PDF | Truth | v4 | `1998e177` | `c1e4ac87` | After |
| --- | ---: | ---: | ---: | ---: | ---: |
| `P8-c`, 4 chapters, chapter 2 titled `Field Notes`, then an `Appendix` of 7 sections | 4 | 1 | 4 | 8 | **4** |
| `P8-d`, 4 chapters, chapter 1 titled `Love Notes`, then `Notes` of 7 | 4 | 1 | 4 | 8 | **4** |
| `P8-a`, 5 chapters, chapter 2 `Field Notes`, `Appendix` of 8 | 5 | 1 | 5 | 1 | **5** |
| `P8-b`, 5 chapters, chapter 2 `Sources`, `Notes` of 9 | 5 | 1 | 5 | 1 | **5** |
| the four controls (an ordinary title on that chapter) | 4, 5 | 1 | 4, 5 | 4, 5 | 4, 5 |
| `R7-a`, `R7-a8`, `R7-a10` (2 x 4 chapters, notes by part), `Explanatory Notes` and `Notes`, 6 files | 8 | 4 | 12, 8, 11, 11, 13, 13 | 10 | 10 |
| `R7-b`, 3 titled chapters then an `Appendix` of 6 (route 3, documented) | 3 | 1 | 7 | 7 | 7 |

Library re-run (`6046-library-sweep.mjs`, the same 84 PDFs, saved as `after-fixround7`): identical to
fix round 6, book by book. Only #46, #47 and #56 change from the baseline (#46 and #47 are the
accepted ones, 39 and 46; **#56 is at 52 against the EPUB's 198**, v4 8). No book is further from its
EPUB's count than v4 except #46 and #47. Aggregates, before / after: PDF count equals the EPUB's
14 / 14, within +-1 of it 23 / 23, EPUB has 3 or more chapters and PDF at most half 36 / 34, largest
chapter over 50% of the text 36 / 34, single chapter 18 / 18.

What this still costs: a heading-shaped line in the body of an early chapter (`Field Notes` as its
own paragraph) or a sentence-like line that carries no full stop and starts or ends with a notes word
leaves the book unread when it is in chapter 1 or 2 (an under-split to v4's count); in a later
chapter the chapters before it are rewritten and the rest stay bare (fix round 8: `fhb` late, 0 worse
than v4, 46 of 200 exact). A chapter *title* of that shape is not one when the numeral above it belongs
to a run (fix round 9; fix round 8 named only the run being cut).

## Fix round 8 (PR #6061, after review pass 9)

Pass 9 found two more routes by which a book can import further from its true chapter count than
v4, both introduced by earlier rounds of this PR. Owner ruling (2026-12-19): apply both of the
reviewer's measured directions, plus a test that only the near-constant-spacing rule decides.

1. **Finding 1: a running folio above a back-matter heading.** pdf-parse emits a folio drawn first on
   a page as `...\n\n16\nNotes`, so the `Notes` heading sat straight under a numeral candidate and the
   fix-round-7 exemption took it for a chapter title: it cut nothing, and the chapter run read on into
   the notes (4 chapters, notes per chapter: truth 4, v4 1, read 8 on a real Chromium PDF). A heading
   is now exempt only when the numeral above it is a member of the run being cut (and, in the
   back-matter check before a later part, a member of a kept run; fix round 9 widens the cut's test to
   a member of any run). A running folio whose page numbers climb from 1 forms a run of its own
   (that is what `isFolio` exists for), and since fix round 9 such a run counts as a run for the title
   rule (`inAnyRun`); a page number that no run takes in does not. (Fix round 8 wrote that a folio is a
   member of a run only when it takes the place of the numeral it equals; that was wrong.) The fix-round-7 claim "back matter comes after body text, never straight under a
   numeral" was false and is corrected above and in `pdf.ts`.
2. **Finding 2: a cut lifted the near-constant-spacing refusal.** The refusal of runs of 8 or more
   near-constant numerals (numbered points, an essay or recipe book: no chapters at all) ran on the
   cut chain only. A heading-shaped line in point 3 to 7 cut the run to 3 to 7 members, below the
   rule's 8, and the points were rewritten as 3 to 7 chapters (truth 1, v4 1). Since round 6's cut
   this happened for `Notes`; fix round 7's wider matcher extended it to `Notes on serving`,
   `Sources and further reading` and `notes from the kitchen`. The refusal (with its sections
   exception) is now also applied to the whole uncut run (`isRefusedAsUniform`); fix round 9 does the
   same for the 3,000-character median bar. "A cut only ever under-splits" was false and is corrected
   (`pdf.ts`, release notes, above).
3. **Minor: "only leaves the book unread"** is true only for a heading-shaped line in chapter 1 or 2.
   In chapter 3 or later the chapters before it are rewritten and the rest stay bare (`fhb` late: 0
   worse than v4, 46 of 200 exact for the plain shape). Corrected in the release notes and `pdf.ts`.
4. **Test comment.** `pdf-normalize.test.ts` credited the near-constant-spacing rule for refusing
   10 and 12 numbered points of 34 to 40 sentences; their median gap is about 2,400 characters, so
   the 3,000-character bar refuses them. The comment is fixed and the rule now has its own cases,
   with points of 50 to 52 sentences that clear the bar.

**Tests** (216 cases in `pdf-normalize.test.ts`, 13 new). At the previous head (`b36f8f9f`) 9 of the
13 are red and the other 4 are green controls (8, 10, 12 and 14 numbered points with no heading-
shaped line); an observed failure at that head was `expected [ 'Chapter 1', 'Chapter 2', ...(6) ] to
deeply equal [ 'Chapter 1', 'Chapter 2', ...(2) ]` for the folio-above-`Notes` case and
`expected 'Preface sentence 0 carries on ...' to be 'Preface sentence 0 carries on ...'` (the
numbered points rewritten) for the cut points. All 13 are green after.

**Mutations** (scratch copies; `pdf.ts` and the test file sha256-identical before and after):
unmutated 216/216; cut exemption without numeral ownership 4 red; kept-run ownership off 1 red;
whole-run uniform refusal off 5 red; `isTooUniform` always false 9 red (the 4 controls and the 5
cut cases, so the spacing rule now has cases of its own); and the earlier mutants re-run: the
recorded-cut block off 5, the cut not recorded 5, the exemption never applied 9, its blank-line skip
off 1, the 7-word limit off 1, the 50-character limit off 1, the sentence-punctuation check off 1.

**Harness.** Every earlier harness (`p6`, `p6r`, `p7r`, `p8r`, `fam6/7/8`, `fh`, `fhb`, `partnotes7/8`,
`stitch7/8`, `lines`, `limits`, `repro`, `intro`, `notes2`, `div`, `misc`, `last2`) re-run with the
comparator in the "prev" slot at `1998e177`, `c1e4ac87` and `b36f8f9f` and after = this head, plus
the reviewer's pass-9 `e1` (folio layouts f0 to f3, `Notes` and `Appendix` headings) and `e3`
(numbered points: `Notes`, `Notes on serving`, `Sources and further reading`, `notes from the
kitchen`, 100 books each). 200 books per family unless stated; "worse" is further from the true count
than v4.

| Family | Worse: `1998e177` | Worse: `c1e4ac87` | Worse: `b36f8f9f` | Worse: head |
| --- | ---: | ---: | ---: | ---: |
| e1 f1 (folio only above the heading), notes per chapter / parts stitched into notes / notes under `Part` headings | 60 / 14 / 0 | 0 / 0 / 0 | 60 / 17 / 2 | **0 / 0 / 0** |
| e1 f2 (folios on every continuation page and above the heading), same three | 10 / 1 / 0 | 8 / 1 / 0 | 10 / 9 / 1 | **8 / 1 / 0** |
| e1 f3 (control: no folio above the heading) | 10 / 1 / 0 | 8 / 1 / 0 | 8 / 1 / 0 | 8 / 1 / 0 |
| e1 f1 / f2 with `Appendix` | as `Notes` | | | 0 / 0 / 0 and 8 / 0 / 0 |
| e3 numbered points, line in point 3 to 7: `Notes`, `Notes on serving`, `Sources and further reading`, `notes from the kitchen` (100 each) | 0 | 100 each | 100 each | **0 each** |
| e3 control (no line), and the 34-sentence points | 0 | 0 | 0 | 0 |
| fh early, late and none, 7 shapes each | 0 to 4 | 0 to 33 | 0 | 0 |
| fhb early, late and none, 7 shapes each | 0 to 4 | 0 to 33 | 0 | 0 |
| nine phrasings, notes under `Part` headings and the first run stitched into the notes (`partnotes8`, `stitch8`) | 0 to 67 | 0 to 77 | 0 | 0 |
| p6, p6r, p7r and p8r families (plain, strays, parts, sections, folio, numbered list, notes, dividers, intro, limits, misc, last2) | 0 | 0 | 0 | 0 |
| **Documented limits**, unchanged: word-titled chapters then notes / then an appendix; `Part N`-titled sections with unnumbered chapters; word-titled chapters with numbered sections | 32 / 31, 198, 7 | same | same | **same** (32 / 31, 198, 7) |

**Not at the bar, now a known limit.** Two f2 / f3 rows were above 0 worse than v4: notes per chapter 8
of 200 and notes stitched into a first part 1 of 200, in the layouts where every continuation page
carries a page number. Owner decision (fix round 9): recorded under Known limits above with the cause
review pass 10 found, not fixed. One more book, in the fhb late notes-per-chapter family (1 of 200),
read further from the truth than at `b36f8f9f` and `c1e4ac87` at this head, still not further than
v4 (the whole-run uniform refusal leaves it an under-split).

Real Chromium PDFs (real `parsePdf`; truth, v4, `1998e177`, `c1e4ac87`, `b36f8f9f`, after):

| PDF | Truth | v4 | `1998e177` | `c1e4ac87` | `b36f8f9f` | After |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `P8-a` (5 chapters, `Field Notes`, appendix of 8) | 5 | 1 | 5 | 1 | 5 | **5** |
| `P8-b`, `P8-c`, `P8-d` | 5, 4, 4 | 1 | 5, 4, 4 | 1, 8, 8 | 5, 4, 4 | **5, 4, 4** |
| four P8 controls | 5, 5, 4, 4 | 1 | | | 5, 5, 4, 4 | **5, 5, 4, 4** |
| `R7-a*` (2 x 4 chapters, notes by part, 6 files) | 8 | 4 | 8 to 13 | 10 | 10 | 10 |
| `R7-b` (documented) | 3 | 1 | 7 | 7 | 7 | 7 |
| `P9-perChapter-folio-heading` (4 chapters, folio above `Notes`, notes per chapter) | 4 | 1 | 8 | 4 | 8 | **4** |
| `P9-stitch-folio-heading` (3 + 4 chapters in two parts, notes under `Part` headings, folio above `Notes`) | 7 | 4 | 9 | 7 | 9 | **7** |
| `P9-byPart-folio-*` (2 x 4 chapters, notes by part, the R7-a shape) | 8 | 4 | 8 to 10 | 10 | 8 to 10 | 10 |
| `P9-*` without the folio, `F9-*` header / footer folio files | | | | | | unchanged from `b36f8f9f` |

Library re-run (`6046-library-sweep.mjs`, the same 84 PDFs, saved as `after-fixround8`): identical to
fix round 7, book by book. Only #46, #47 and #56 change from the baseline (#46 and #47 are the
accepted ones; #56 is at 52 against the EPUB's 198, v4 8). No book is further from its EPUB's count
than v4 except #46 and #47. Aggregates, before / after: PDF count equals the EPUB's 14 / 14, within
+-1 of it 23 / 23, EPUB has 3 or more chapters and PDF at most half 36 / 34, largest chapter over 50%
of the text 36 / 34, single chapter 18 / 18.

Server: `vitest run src/parsers src/routes/import` 1158 passed (18 skipped); `pdf-real.test.ts` under
the slow config 5/5; `npm run typecheck` and eslint on the changed files clean.

## Fix round 9 (PR #6061, after review pass 10)

Pass 10 confirmed both pass-9 problems fixed and found one more shape worse than v4, plus an owed
trade-off decision and some false claims. Owner rulings (2026-12-19): apply the reviewer's measured
fix; use the "any run" title rule; pin the two untested branches; record the f2 / f3 residue as a
known limit; correct the false claims.

1. **Finding 1: a cut still lifted the 3,000-character median bar.** Pass 9's fix refused a cut run
   when the uncut run was near-constant, but the median-gap bar was still tested on the cut part only.
   Numbered points whose median gap is under 3,000 characters on the whole, with the long points first
   and a notes-shaped line in point 3 to 7, left the points before the line clearing the bar on their
   own, and they were rewritten as 4 to 7 chapters (truth 1, v4 1; a real Chromium PDF of 10 points with
   `Notes` in point 4 read 5). The cut is now refused when the uncut run is too tight as well:
   `if (cut < whole.length && (isRefusedAsUniform(whole) || isTooTight(gapsOf(whole)))) continue;`.
2. **The title rule is "the numeral above it belongs to any run".** Fix round 8 named the run being
   cut. A chapter's own numbered section titled `Sources`, `Notes` or `Glossary` sits under a section
   numeral, which is a member of the sections run and of no chapter run, so it cut the chapters short.
   The exemption is now `inAnyRun`, the numerals of every run (`chains`), cut or kept. Exact counts of
   the seeded `C1` family (a heading-shaped title on a numbered section, 200 books; notes under `Part`
   headings / none / one run): `1998e177` 188 / 197 / 185; `b36f8f9f` 188 / 197 (reviewer); `3424efb7` (round
   8's rule) 32 / 50 / 45; this head 180 / 185 / 177. Other families' exact counts moved too, none
   worse than v4: `B1` (a heading-shaped title in part 2) 27 / 113 / 87 to 30 / 102 / 61, `B3` (untitled
   parts) 24 / 109 / 78 to 30 / 94 / 45 (notes under `Part` headings / none / one run), `A cont`
   notes after each chapter, short notes 41 to 40, and every other row of the table below unchanged
   (pass 11 found this incomplete: short notes grouped per chapter, family `T1`, fell from 200 to 131 of 200
   exact, 89 with the groups labelled by chapter title; fixed in fix round 10).
   The page-number-above-a-heading families of pass 9 (`e1` f1, f2, f3 with `Notes` and `Appendix`, the
   `P9-*` PDFs) stay at 0 worse (f1) and at the same figures as before (f2, f3).
3. **Minor 1: two branches were pinned by no test.** A chapter title shaped like a heading in part
   one must not stand between the parts (the kept-run exemption in `afterBackMatter`): `Part Two` is
   still read. The sections exception in the uncut-run uniform check: 8 near-equal chapters with 3 sections
   each and a `Notes` line in chapter 4, 5 or 6 read the chapters before it. The new title rule does not
   subsume the kept-run branch (it works on kept runs only, in the divider scan), so both are pinned.
4. **Minor 2 and the false claims.** "A folio is never a member of the chapter run" (the fix-round-8
   write-up, `pdf.ts`, the release note) was false: a page number equal to the next chapter number
   can take that chapter's place (the stray limit above). "Numbered points under 3,000 characters are
   not read as chapters" and "a cut under-splits" (`pdf.ts`, the write-up, the release note, the PR
   body) are now true. `RELEASE_NOTES.md` lists three kinds of book, not two. The PR body's "the only
   ones the near-constant-spacing rule decides" is dropped: its own mutation figure (9) said the 5 cut
   cases are decided by it as well.
5. **The f2 / f3 residue is a known limit** (owner decision), with the cause above; #6074 is its fix.

**Tests** (229 cases in `pdf-normalize.test.ts`, 13 new). At `3424efb7` 8 of the 13 are red and 5
are green pins. Red: the 5 cut-points cases (`expected 'Preface sentence 0 carries on ...' to be 'Preface
sentence 0 carries on ...'`, the points rewritten as chapters) and the 3 section-title cases (`expected []
to deeply equal [ 'Chapter 1', 'Chapter 2', ...(2) ]`, nothing read). Green before and after, red under
their mutants: the control without a line, the Part Two case (kept-run branch) and the 3 sections-exception
cases. All 13 are green after.

**Mutations** (scratch copies; `pdf.ts` and the test file sha256-identical before and after):
unmutated 229/229. New: the whole-run tight refusal off 5 red; the title rule back to the cut run only 3
red; the kept-run branch (every heading counts) 1 red; the sections exception removed 4 red (one of
them an existing test, the 3 new ones cover the cut path). Earlier mutants re-run: the whole-run uniform
refusal off 5, `isTooUniform` always false 9, the cut exempting any numeral 4, the cut exemption never
applied 13, the kept-run exemption never applied 1, the recorded-cut block off 5.

**Harness.** Every earlier harness (p6, p6r, p7r, p8r with their `fam`, `fh`, `partnotes`, `stitch`, `lines`,
`limits`, `repro`, `intro`, `notes2`, `div`, `misc`, `last2`) re-run with the comparator at `1998e177`, `c1e4ac87`,
`b36f8f9f` and `3424efb7`: the logs are identical to fix round 8's, line by line (217 parsed rows, none
differs from `3424efb7` in worse or exact count). The reviewer's pass-9 and pass-10 files re-run at
the same four refs and this head: `e1` (f0 to f3, `Notes` and `Appendix`), `e3`, the paired probe `e3p`
(400 books a row), `fh` / `fhb` (early, late, none), `stitch8` / `partnotes8` under nine phrasings, `pa` (one-page
and 1-to-2-page chapters) and `pbc` (`B1` to `B3`, `C1` to `C3`, three notes layouts). 200 books per family
unless stated.

| Family | Worse: `1998e177` | Worse: `c1e4ac87` | Worse: `3424efb7` | Worse: head |
| --- | ---: | ---: | ---: | ---: |
| **e3p paired probe**, books the line makes worse than v4: random 30 to 60 / longest first / random 20 to 60 / 40 to 56 sentences (400 each) | 5 / 7 / 2 / 0 | 22 / 58 / 11 / 58 | 50 / 126 / 58 / 0 | **4 / 7 / 1 / 0** |
| e3 (100 books each; the control 0 in all) | 0 | 32 | 0 | 0 |
| e3 longest first (points 1 to K 50 sentences, the rest 22) | 46 | 100 | 95 | **46** (the whole run's median is over 3,000 characters, the documented list limit; `1998e177`, which has no cut, reads the same 46) |
| e1 f1, notes per chapter / stitched / notes under `Part` headings (`Notes`; `Appendix` the same) | 60 / 14 / 0 | 0 | 0 | **0 / 0 / 0** |
| e1 f2 and f3 (a page number on every continuation page), the same three | 10 / 1 / 0 | 8 / 1 / 0 | 8 / 1 / 0 | 8 / 1 / 0 (documented limit) |
| fh, fhb early / late / none, 7 shapes each | 0 to 4 | 0 to 33 | 0 | 0 |
| nine phrasings (`stitch8`, `partnotes8`) | 0 to 64 | 0 to 77 | 0 | 0 |
| `B1`, `B2`, `B3` x 3 notes layouts | 0 to 7 | 0 | 0 | 0 |
| `C1` x 3 notes layouts (a heading-shaped section title) | 0 / 0 / 2 | 2 / 6 / 8 | 0 / 0 / 1 | **0 / 0 / 2** (see below) |
| `C2` (a heading-shaped body line in a section) x 3 | 1 / 0 / 0 | 4 / 2 / 2 | 1 / 0 / 0 | 1 / 0 / 0 (the same seed, #24, at every ref) |
| `C3` x 3 | 11 / 0 / 0 | 9 / 0 / 7 | 0 | 0 |
| `A` one-page chapters, per chapter notes (a page number equal to the next chapter number) | 21 | 21 | 19 | 19 (documented limit) |
| `A` one or two pages, per chapter notes | 12 | 9 | 1 | 1 (documented limit) |
| p6, p6r, p7r, p8r families | 0 | 0 | 0 | 0 |
| **Documented limits**: word-titled chapters then notes / appendix; `Part N`-titled sections with unnumbered chapters; word-titled chapters with numbered sections | 32 / 31, 198, 7 | same | same | **same** |

**Two books further than v4 (the second found by pass 11); the first accepted (owner, 2026-12-20).** In `C1` with one run of notes (`once`), seed 183 (3 chapters, the last
with 6 numbered sections, section 3 titled `Sources`) reads 6 at this head and 3 at `3424efb7` (truth 3, v4
1; `1998e177` reads 6 as well). Under round 8's rule the `Sources` heading cut the chapter run to its first 3
members; under the any-run rule the heading is exempt (its numeral belongs to the chapter's sections
run), so the chapter run goes on through sections 4 to 6, which look like openers of chapters 4 to 6
because a restart at 1 (the notes) follows. That is the "last chapter with more sections than the book
has chapters" shape the first-run rule does not tell apart, previously masked by the cut. Pass 11
re-measured it: 2 of 200 in one of the three notes layouts of `C1` (seeds 151 and 183; the 1 recorded
here was seed 183 alone; seed 151 is worse than v4 at every ref, `3424efb7` included, where it is the one
worse book), and head over-splits by 1 or 2 where `3424efb7` was exact in 7 (one run of
notes) and 3 (notes under `Part` headings) books, none worse than v4. Seeds in `C1` with notes under
`Part` headings and with no notes stay at 0 worse. Neither seed is worse than v4 since fix
round 10 (`C1` 0 worse in all three layouts). The owner kept the any-run rule (180 / 185 / 177 exact)
over round 8's (32 / 50 / 45 exact; not 0 worse everywhere in `C1`: seed 151) and
recorded this book under Known limits (a record fix round 10 removes); the owner also accepted the one-page (19 of 200) and 1-to-2-page
(1 of 200) per-chapter-notes layouts as part of the page-number limit.

Real Chromium PDFs (real `parsePdf`; truth, v4, `1998e177`, `c1e4ac87`, `3424efb7`, head):

| PDF | Truth | v4 | `1998e177` | `c1e4ac87` | `3424efb7` | Head |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `P8-a` to `P8-d` (a chapter titled `Field Notes`, `Sources` or `Love Notes`, then back matter) | 5, 5, 4, 4 | 1 | 5, 5, 4, 4 | 1, 1, 8, 8 | 5, 5, 4, 4 | **5, 5, 4, 4** |
| the four P8 controls | 5, 5, 4, 4 | 1 | 5, 5, 4, 4 | 5, 5, 4, 4 | 5, 5, 4, 4 | 5, 5, 4, 4 |
| `R7-a*` (2 x 4 chapters, notes by part, 6 files) | 8 | 4 | 8 to 13 | 10 | 10 | 10 |
| `R7-b` (documented) | 3 | 1 | 7 | 7 | 7 | 7 |
| `P9-perChapter-folio-heading` / `-none` / `-cont` | 4 | 1 | 8 / 8 / 4 | 4 | 4 | **4** |
| `P9-stitch-folio-heading` / `-none` / `-cont` | 7 | 4 | 9 | 7, 7, 9 | 7, 7, 9 | **7, 7, 9** |
| `P9-byPart-folio-*` | 8 | 4 | 8 to 10 | 10 | 10 | 10 |
| `F9-*` header and footer page number files (8) | 4 / 8 | 1 / 4 | | | | unchanged from `3424efb7` |
| **`P10-points-Notes`** (10 points, `Notes` in point 4) | 1 | 1 | 1 | 5 | 5 | **1** |
| **`P10-points-Sources`** (`Sources and further reading`) | 1 | 1 | 1 | 1 | 5 | **1** |
| `P10-points-none` (control) | 1 | 1 | 1 | 1 | 1 | 1 |
| `P10-residue-cont3-heading` / `-none` (4 chapters of 4 pages, notes per chapter; documented limit) | 4 | 1 | 9 | 9 | 9 | 9 |
| `P10-residue-cont2-none` (chapters of 3 pages; documented limit) | 4 | 1 | 9 | 5 | 5 | 5 |
| `P10-residue-cont3-folio-heading` / `-folio-none` | 4 | 1 | 1 | 1 | 1 | 1 |

Library re-run (`6046-library-sweep.mjs`, the same 84 PDFs, saved as `after-fixround9`): identical to
fix round 8, book by book. Only #46, #47 and #56 change from the baseline (#46 and #47 are the accepted
ones; #56 is at 52 against the EPUB's 198, v4 8). No book is further from its EPUB's count than v4
except #46 and #47. Aggregates, before / after: PDF count equals the EPUB's 14 / 14, within +-1 of it 23 /
23, EPUB has 3 or more chapters and PDF at most half 36 / 34, largest chapter over 50% of the text 36 /
34, single chapter 18 / 18.

Server: `vitest run src/parsers src/routes/import` 1171 passed (18 skipped); `pdf-real.test.ts` under the
slow config 5/5; `npm run typecheck` and eslint on the changed files clean.

## Fix round 10 (PR #6061, after review pass 11)

Pass 11 found two more shapes by which a book imports further from its true chapter count than v4 or
loses a read the earlier rounds had, plus claims that did not match the measurements. Owner ruling
(2026-12-20): apply both measured fixes (V1 and V2), correct the claims, and check the result with a
targeted battery, not a full review. The reviewer's V3 (folio runs exempt a heading) and V4 (the
divider scan asks any run) are not applied; those shapes stay as documented.

1. **Finding 1 (V1): a last chapter whose numbered sections outnumber the chapters, then numbered
   notes.** A numeral that could also be the next section is a chain member only when a restart at 1
   follows it or the chain goes on and a restart comes later (`lastRestart`, the last 1 anywhere in the
   text). Behind a `Notes` heading the first note is such a restart, so sections n + 1 to k joined the
   chapter run and the book read k chapters (a real Chromium PDF of 4 chapters, the last with 9 sections,
   then `Notes` and 6 notes: truth 4, v4 1, read 9). `lastRestart` now counts only restarts before the
   first back-matter heading that is not a title (`firstBack`). In the titled variant (one section titled
   `Sources`, `Notes`, `Glossary`, `Field Notes`, `Notes on the text`, `Bibliography` or `Appendix`) the
   any-run rule exempts that heading and doubled the failure; V1 fixes both.
2. **Finding 2 (V2): chapters, `Notes`, then short notes grouped per chapter.** The chapter run reads on
   into the first notes group past the heading, the heading cuts it back to the n chapters, and the whole
   uncut run's median gap, set by the short notes, tripped fix round 9's whole-run tight refusal: the
   chapters read as 1 (truth 4, v4 1; `T1` 200 of 200 exact at `3424efb7`, 131 at `12fbf6aa`, 89 with
   each group labelled by its chapter). The whole-run tight refusal is now skipped when a restart at 1
   lies between the cutting heading and the next member of the uncut run: what lies past the heading is
   a later numbered run, not chapters (`throughRestart`). The near-constant-spacing refusal is unchanged.
3. **V1 and V2 are not redundant, but only barely.** Each alone restores the ordinary `T1` books (short
   notes in groups of 14 + 5, 12 + 9 + 4 + 6): removing V2 leaves every ordinary test green, removing V1
   leaves the 3 and 4 chapter cases green too. V2 decides one shape: each notes group has exactly one more
   note than the last numeral the run reached and the next group restarts at 1 (groups of 4, 5, 6, 7, 8,
   9 behind 3 chapters), where the run threads through one note of every group. Over 6,000 seeded books of
   that shape (groups of n + 1, n + 2 and so on, mixed with random ones) V1 alone and V1 + V2 differ in 63, V1 alone leaving the 3 chapters unread (an under-split,
   not worse than v4), so V2 is kept as the owner chose, with a test of its own.
4. **Claims corrected.** `pdf.ts`: the title-rule comment (it said "a chapter's, or a chapter's own
   section's" numeral; the rule asks every run found: chapters, sections, notes, folio runs, refused runs),
   and the `titleUnder` comment (a running folio is not "a member of no run"; a page number the runs found
   do not take in is). The fix-round-8 item 1 (`A running folio is a member of a run only when it takes the
   place of the numeral it equals`) and the page-number limit's "reviewer's measured scratch direction"
   (pass 10 marked dropping page-top numerals as not measured; only `MAX_STRAY_NUMERALS` = 64 was) are
   corrected above. The `C1` text now agrees with its table (2 of 200 worse at the previous head, seeds 151
   and 183; 1 at `3424efb7`, seed 151). The release notes' "never worse than the unrewritten import in the
   seeded books" for a last chapter with many sections and their two lists of limits are corrected: the
   heading-less variant of the last-chapter shape is a new limit (above), the `C1` limit is gone, and the
   page-number limit is not scoped to "chapters four or more pages long" (it also covers the owner-accepted
   one-page and one-to-two-page layouts).

**Tests** (242 cases in `pdf-normalize.test.ts`, 13 new). At `12fbf6aa` 11 of the 13 are red and 2 are
green controls (groups of 8 + 5 and 8 + 5 + 4 + 6, which that head already read). Observed failures
at `12fbf6aa`: `expected [ 'Chapter 1', 'Chapter 2', ...(7) ] to deeply equal [ 'Chapter 1', 'Chapter 2',
...(2) ]` for the 7 last-chapter cases (9 read for 4), and `expected [] to deeply equal [ 'Chapter 1',
'Chapter 2', ...(2) ]` for the short-notes cases (nothing read). All 13 are green after.

**Mutations** (scratch copies built from this head; `pdf.ts` and the test file untouched):
- V1 alone off (`lastRestart` back to the last 1 anywhere): 7 red, `Tests 7 failed | 235 passed (242)`: the
  last-chapter case with no section titled and the six titled ones (`Sources`, `Notes`, `Glossary`,
  `Field Notes`, `Bibliography`, `Appendix`), each `expected [ 'Chapter 1', 'Chapter 2', ...(7) ] to deeply
  equal [ 'Chapter 1', 'Chapter 2', ...(2) ]`.
- V2 alone off (the tight refusal unconditional again): 1 red, `Tests 1 failed | 241 passed (242)`: `reads 3
  chapters when the notes come in groups of 4, 5, 6, 7, 8 and 9`, `expected [] to deeply equal [ 'Chapter 1',
  'Chapter 2', ...(1) ]`.
- Both off (the `12fbf6aa` extractor under these tests): 11 red.
The earlier mutants of fix rounds 8 and 9 were not re-run: this change touches neither the cut, the title
rule nor the uniform refusal.

**Harness.** The reviewer's pass-11 generators (`n11`: `T1`, `T1` labelled, `T2`, `T3`, `C0L`, `C1L`, `C1M`,
`S1`, the folio layout `F`; with `T4` and `B4` on) and the earlier battery (`e1` f0 to f3 with `Notes` and
`Appendix`, `e3`, the paired probe `e3p`, `fh` / `fhb`, `stitch8`, `partnotes8`, `pa`, `pbc`) re-run with the
`12fbf6aa` extractor beside this head, plus the implementer's p6 / p6r / p7r / p8r harness (148 rows) run
twice, once with `12fbf6aa` and once with this head in the comparator slot. 200 books per family unless stated.

| Family | Worse than v4, `12fbf6aa` | Worse than v4, head | Exact, `12fbf6aa` / head |
| --- | ---: | ---: | ---: |
| `C0L` (last chapter with n + 1 to 12 sections, then `Notes`; `Sources` / `Appendix` headings) | 101 (111 / 107) | **0** | 0 / 178 (177 / 174) |
| `C1L` (one section titled like back matter; `Sources` / `Appendix` headings) | 104 (92 / 107) | **0** | 0 / 179 (165 / 171) |
| `T1` short notes per chapter, first group longer than n (`Sources` / `Appendix`) | 0 | 0 | 131 / **200** (113 / 200, 128 / 200) |
| `T1` with each group labelled by its chapter's title | 0 | 0 | 89 / **200** (83 / 199, 87 / 200) |
| `T2` once, `T3` short chapters then notes | 0 | 0 | 200 and 172, unchanged |
| `T4` titled parts with short notes, by part / per chapter | 0 | 0 | 28 / 29 and 28 / 79 |
| `C1M`, `S1` (`n11`) | 0 | 0 | 200 / 200 and 163 / 163 |
| **e3p paired probe**, books the line makes worse than v4: random 30 to 60 / longest first / random 20 to 60 / 40 to 56 sentences (400 each) | 4 / 7 / 1 / 0 | **4 / 7 / 1 / 0** | |
| e3 longest first | 46 | 46 (documented list limit) | |
| `e1` f1, f2, f3, notes per chapter / stitched / under `Part` headings (`Notes`, `Appendix`) | 0 / 0 / 0, 8 / 1 / 0, 8 / 1 / 0 | same (documented limit) | |
| `e1` f0 `notesByPartTitled` / `stitchPartNotes` / `partsNotesOnce` | 0 | 0 | 11 / 15, 42 / 19, 47 / 75 |
| `fh` early / late / none, `partsNotes` | 0 | 0 | 37 / 63, 40 / 63, 35 / 57 |
| `stitch8`, `stitchPartNotes` under nine phrasings | 0 | 0 | 36 to 55 down to 23 to 36 |
| `partnotes8`, `notesByPartTitled` under nine phrasings | 0 | 0 | 10 to 16 to 9 to 18 |
| `pbc` `B1` / `B3` notes under `Part` headings / none / one run | 0 | 0 | 30 / 30 to 16 / 16; 102 / 94 unchanged; 61 / 45 to 88 / 70 |
| `pbc` `C1` (a heading-shaped section title), notes under `Part` headings / none / one run | 0 / 0 / 2 | **0 / 0 / 0** | 180 / 185 / 177 to 183 / 185 / 180 |
| `pbc` `C2` (a body line in a section), the same three | 1 / 0 / 0 | **0 / 0 / 0** | 27 / 29 / 22 to 32 / 29 / 24 |
| `A` one-page / one-to-two-page per-chapter notes (page number equal to the next chapter number) | 19 / 1 | 19 / 1 (documented limit) | |
| `A` continuation pages, short notes once | 0 | 0 | 40 / 41 |
| folio layout `F` (a page number first on every page, openers included, `Notes` under a page number) | 7 | 7 (pass 11 minor 1, V3 not applied) | 10 / 10 |
| p6, p6r, p7r, p8r harness, 148 rows | 536 (summed) | 536; no row gains a book | 10,360 / 9,859 (summed) |
| **Documented limits**: word-titled chapters then notes / appendix; `Part N`-titled sections with unnumbered chapters; word-titled chapters with numbered sections | 32 / 31, 198, 7 | same | |
| last chapter with n + 1 to 12 sections, then notes with **no** heading (new limit) | 105 | 105 | 0 / 0 |

Across the pass-11 battery the exact count sums to 13,356 at `12fbf6aa` and 15,541 at this head (the
families above and the rest of the files); across the implementer's 148 rows it falls from 10,360 to
9,859. The reviewer's figure for his own 171 rows (11,980 to 11,524) was taken over a different basket,
so these are not directly comparable. Where exact counts fall they fall for the shape pass 11 named (and, found by pass 12, for ordinary chapters with 0 to 5
sections followed by `Notes`: see fix round 11):
a stitched part's notes restart after a heading and the second part now stays bare (an under-split, never
worse than v4): the implementer's `stitchParts` `[Notes]` 44 to 26 and 13 to 25 fewer under every phrasing,
`pbc` `B1` / `B3` under `Part` headings 30 to 16, and `e1` f0
`stitchPartNotes` 42 to 19; in the other direction `partsTitledNotes` 34 to 56, `partsNotes` 35 to 40
up to 57 to 63 and `e1` f0 `partsNotesOnce` 47 to 75. No row's count of books worse than v4 rises.

Real Chromium PDFs (real `parsePdf`; the 71 files of the earlier rounds and pass 11): only the five that
fix round 10 is for change. Truth, v4, `12fbf6aa`, head:

| PDF | Truth | v4 | `12fbf6aa` | Head |
| --- | ---: | ---: | ---: | ---: |
| `P11-lastsec-4x9-none` (4 chapters, the last with 9 sections, `Notes`, 6 notes) | 4 | 1 | 9 | **4** |
| `P11-lastsec-3x8-none`, `-Sources` | 3 | 1 | 1 | **3** |
| `P11-shortnotes-14-5`, `-12-9-4-6` | 4 | 1 | 1 | **4** |
| the other 66 (including `P10-points-Notes` and `-Sources`, 1) | | | | unchanged |

Library re-run (`6046-library-sweep.mjs`, the same 84 PDFs, saved as `after-fixround10`): identical to
fix round 9 except #56, which moves from 52 to 40 against the EPUB's 198 (closer to it than v4's 8, further than fix round 9's 52).
Only #46, #47 and #56 change from the baseline; #46 and #47 are the accepted ones. No book is further
from its EPUB's count than v4 except #46 and #47. Aggregates, before / after: PDF count equals the
EPUB's 14 / 14, within +-1 of it 23 / 23, EPUB has 3 or more chapters and PDF at most half 36 / 34,
largest chapter over 50% of the text 36 / 34, single chapter 18 / 18.

Server: `vitest run src/parsers src/routes/import` 1184 passed (18 skipped); `pdf-real.test.ts` under the
slow config 5/5; `tsc --noEmit` and eslint on the changed files clean.

**Found and not fixed.** A last chapter with more numbered sections than the book has chapters, followed
by numbered notes with no heading ahead of them (`X1`, above), is worse than v4 in 105 of 200 seeded books
at every ref since `1998e177`: not introduced or changed by this round, not previously recorded.

## Fix round 11 (PR #6061, after review pass 12)

Pass 12 (a targeted review of `5cdc412a`, the 13 new cases and the fix-round-10 records) found one 🟠 in V2 and
five minors. Owner decision 2026-12-20: fix round 11 with a narrow check. Not applied, by the owner's ruling:
the folio-run exemption (V3) and the divider any-run check (V4).

1. **V2 lifted the whole-run tight refusal for any `1` after the heading (🟠).** `throughRestart` asked only
   for a `1` between the cutting heading and the uncut run's next member. For short notes grouped per
   chapter that `1` begins the count that member carries on. For numbered points it does not: a heading-shaped
   line inside a point followed by a short numbered list put a `1` there, the list ended before point K + 1,
   and points 1 to K passed on their own median again, which is the shape the whole-run tight refusal was added
   for in fix round 9 (real PDF `P12-points-list-Notes`: 12 points, `Notes` closing point 4, a 3-item list under
   it; truth 1, v4 1, `12fbf6aa` 1, `7baabd07` 5). **V2′** counts the restart only when the numerals from its
   last `1` before the next member count 1, 2 ... and number exactly that member's value less one (so the
   member carries on the count). `pdf.ts` `throughRestart`.
2. **V1 turned the later-restart rule off for any early back-matter-shaped line (🟡 3).** `firstBack` was the
   first back-matter heading anywhere, so `A note on sources`, `Translator's Notes`, a contents line such as
   `Notes 245` or a `Glossary` before chapter 1 made `lastRestart` -1 for the whole book, notes or none.
   **V1′** takes `firstBack` only after the first candidate `1` (`firstOne`). The `pdf.ts` comment and the
   release note no longer call that heading "the first of numbered notes".
3. **Two conditions no test pinned (🟡 1).** The upper bound of the restart window (`c.index < whole[cut].index`)
   and the `!titleUnder.has(i)` of `firstBack` each get a test that fails without them (below).

**Tests** (`pdf-normalize.test.ts`: 255 cases, 13 new; `vitest run src/parsers src/routes/import` 1197 passed,
18 skipped, 30 files passed and 1 skipped; `pdf-real.test.ts` under the slow config 5/5; server `tsc --noEmit`
and eslint on the two changed files exit 0):
- numbered points with a `Notes` line and a list under it, two generated shapes (13 points with the line in
  point 4 and a 3-item list, 9 points with the line in point 7 and a 2-item list), each with a no-line control
  (green at `7baabd07`, which read these as chapters only with the line);
- the same points with the line and numbered notes at the end of the book (as many notes as the point after
  the line is numbered less one), which pins the upper bound;
- a back-matter-shaped line before chapter 1 (`A note on sources`, `Notes 245`, `Translator's Notes`,
  `Glossary`) before 5 chapters of which chapters 3 and 5 hold 3 sections each, with a no-line control;
- chapter 1 or 2 titled `Field Notes` in the same 5 chapters, which pins the title exemption of `firstBack`.

**Mutations** (scratch copies of this head, run on the final 255-case file; the repo files are byte-identical
before and after). V2′ and V1′ alone off are exactly the `7baabd07` extractor's two conditions:
- V2′ off (any `1` after the heading lifts the refusal): `Tests 2 failed | 253 passed (255)`, `leaves the points
  alone when "Notes" and a list stand inside case 0` and `... case 1`.
- V1′ off (`firstBack` anywhere): `Tests 4 failed | 251 passed (255)`, `reads the 5 chapters when "A note on
  sources" / "Notes 245" / "Translator's Notes" / "Glossary" stands before chapter 1`.
- the upper bound `c.index < whole[cut].index` removed: `Tests 3 failed | 252 passed (255)`, `leaves the points
  alone when numbered notes close the book (case 0)` and `(case 1)`, and the fix-round-10 case `reads 3 chapters
  when the notes come in groups of 4, 5, 6, 7, 8 and 9`.
- `!titleUnder.has(i)` removed from `firstBack`: `Tests 2 failed | 253 passed (255)`, `reads the 5 chapters when
  chapter 1 is titled "Field Notes"` and `... chapter 2 ...`.

**Measurements** (200 books per family unless stated; `7baabd07` against this head, the reviewer's generators
and the implementer's harness; worse = further from the truth than v4). Only the rows below change (and the one exact count after them); every other
row of the pass-11 battery is identical to `7baabd07`: `T1`, `T1` labelled, `T2`, `T3`, `C0L`, `C1L`, `C1M`,
`S1`, `F`, `T4` with `B4`, `e1` f0 to f3, `e3`, `e3p`, `fh` / `fhb`, `stitch8`, `partnotes8`, `pbc`.

| Family | `7baabd07` | Head |
| --- | ---: | ---: |
| `e3s` paired probe (points, a heading-shaped line and a 2 to 6 item list under it; books the line makes worse than v4, 400 each): random 30 to 60 / longest first / random 20 to 60 / a single `1` / random 40 to 56 | 40 / 96 / 39 / 50 / 0 | **1 / 0 / 0 / 0 / 0** |
| `e3n` (the line in point 3 to 7, numbered notes at the end of the book) | 1 | 1 |
| `e3p` (the line, no list): random 30 to 60 / longest first / 20 to 60 / 40 to 56 (400 each) | 4 / 7 / 1 / 0 | 4 / 7 / 1 / 0 |
| `g12` front line (a back-matter-shaped line before chapter 1), further from the truth than `12fbf6aa`: no notes 0.3 / 0.7 sectioned | 10 / 13 | **0 / 0** |
| the same with `Notes` once, 0.3 / 0.7 sectioned | 17 / 13 | **8 / 1** |
| the same with notes per chapter, 0.3 / 0.7 | 16 / 12 | **6 / 1** |
| the same, chapters titled, `Notes` once | 19 | **2** |
| `g12` worse than v4 with a front line, `Notes` once 0.3 / 0.7, per chapter 0.3 / 0.7 (`12fbf6aa`: 1 / 4 / 2 / 4) | 0 / 0 / 0 / 0 | 0 / 0 / 0 / 0 |
| `T1` (`Notes` / `Sources` / `Appendix`), exact | 200 / 200 / 200 | 200 / 200 / 200 |
| `T1` labelled, exact | 200 / 199 / 200 | 200 / 199 / 200 |
| `C0L`, `C1L`, exact (`Notes` / `Sources` / `Appendix`) | 178 / 177 / 174, 179 / 165 / 171 | same |
| `T4` by part / per chapter, exact | 29 / 79 | 29 / 79 |
| `X1` (last chapter n + 1 to 12 sections, then notes with no heading), worse than v4 | 105 | 105 |
| `pbc` `C1` / `C2`, notes under `Part` headings / none / one run, exact | 183 / 185 / 180, 32 / 29 / 24 | same, 0 worse in all |
| `stitch8` `stitchPartNotes` under nine phrasings, exact | 23 to 36 | 23 to 36 |
| the implementer's p6 / p6r / p7r / p8r harness, 148 rows: worse than v4 / exact (summed) | 536 / 9,859 | 536 / 9,859, no row differs |

One exact count falls with no book worse than v4: the `pa` layout `A` with continuation pages and short notes once, 41 to 40
of 200 (page-boundary shape, not investigated further).

The pass-12 reviewer's figures (`12fbf6aa` and this head's V2′) reproduce: `e3s` 40 / 96 / 39 / 50 down to 1 / 0 / 0 / 0.
(The four `g12` front-line rows above were first recorded from two different generators, 12 / 17, 19 / 18, 19 / 18, 19 for
`7baabd07` and 0 / 0, 9 / 1, 7 / 2, 2 for the head; fix round 12 re-measured both columns with one generator, the pass-13
reviewer's `g12`, and the table now shows those figures, which are the same at `9cbb008e` and at the fix-round-12 head.)

**Cost of V1, recorded** (found by pass 12, 🟡 3; it was not in the fix-round-10 record). V1 makes
`firstBack` the first back-matter heading anywhere, so it also costs exact counts where chapters with 0 to
5 numbered sections each are followed by `Notes`: the notes' restart used to mask the "a chapter with exactly k
sections, then section-less chapters" limit, and now does not. Exact counts, `12fbf6aa` against this head
(0 worse than v4 in every row, the same as at `7baabd07`): 30% of chapters sectioned, one notes run 193 to 184;
30%, notes per chapter 194 to 184; 70%, one notes run 188 to 189; 70%, notes per chapter 187 to 191. A
chapter 3 with 3 sections in a 9-chapter book reads 3 (was 10, the pass-12 example): the book reads like the same
book without notes. With a back-matter-shaped line before chapter 1, V1′ removes the further cost V1 added (10 of 200 further
from the truth than `12fbf6aa` with no notes at all, 17 with one notes run, down to 0 and 8, one generator: see the table); the rest of the
17 to 8 is this ordinary cost.

**One read that fix round 11 called a residue of V2′, corrected in fix round 12.** Real PDF `P12-points-list-Sources` (the
line `Sources and further reading` closing point 4, a 4-item list; truth 1, v4 1) reads 5. It is not a residue of V2′ and the
line does not cause it: the 4-item list under point 4 makes point 5 read as item 5 of that list, the chain stops at 4, and
three long points pass on their own; the book reads 5 at `3424efb7`, `12fbf6aa`, `7baabd07` and `9cbb008e` with or without the
line. It is known limit 6 (above), far more common than "1 of 400": 50 to 269 of 400 seeded books in five layouts. The
"1 of 400" in the random 30-to-60 `e3s` row is a different book (seed 283, a 3-item list in point 6, where the line's own
characters lift the whole-run median from 2,994.5 to 3,003.5), and it reads the same at `12fbf6aa`.

**Real PDFs** (the 71 files of the earlier rounds, the 8 `P11-*` and 4 `P12-*`: 83): only one changes.
`P12-points-list-Notes` 5 to **1** (truth 1, v4 1). The four `P11-shortnotes` read 4 and `P11-lastsec-4x9-none`
reads 4 as at `7baabd07`; `P11-lastsec-3x8-none` and `-Sources` read 3; `P12-points-list-control` 1,
`P12-points-noList-Notes` 1, `P12-points-list-Sources` 5 (known limit 6, not a V2′ residue).

**Library re-run** (`6046-library-sweep.mjs`, the same 84 PDFs, saved as `after-fixround11`; book numbers only):
identical to fix round 10 except #56, which moves from 40 to 52 against the EPUB's 198 (v4 8): back to fix round
9's 52, which V1 had moved to 40 and V1′ restores; closer to the EPUB than v4. Only #46, #47 and #56 change from
the baseline; #46 and #47 are the accepted ones (39 and 46). No book is further from its EPUB's count than v4
except #46 and #47. Aggregates, before / after: PDF count equals the EPUB's 14 / 14, within +-1 of it 23 / 23,
EPUB has 3 or more chapters and PDF at most half 36 / 34, largest chapter over 50% of the text 36 / 34, single
chapter 18 / 18.

**Records corrected.** "Read right" and "reads exact" for the last-chapter-with-many-sections-then-`Notes` fix
overstated it: 178 of 200 are exact (177 under `Sources`, 174 under `Appendix`), and the 22 whose last chapter has
exactly n + 1 sections read n + 1 as before (none worse than v4). Corrected in the release notes, the PR body's
limit (4) and the two places above. The "first of numbered notes" wording for the heading V1 uses is gone from the
`pdf.ts` comment and the release note. The PR body's `stitchPartNotes` range ("36 to 53 down to 27 and 28") is
36 to 55 down to 23 to 36, re-measured at this head. The "closer, not further" for #56 in fix round 10 is "closer to
the EPUB than v4's 8, further than fix round 9's 52". The release-note sentence that numbered points are not read as
chapters "also when a heading-shaped line sits inside one of them" is true again for a short numbered list under the
line, with the one exception above (corrected in fix round 12: that exception is known limit 6, and it is qualified by
known limit 5 where other points also hold lists).

## Fix round 12 (PR #6061, after review pass 13)

Pass 13 (a narrow check of `7baabd07..9cbb008e`) found two 🟠 and four 🟡. Owner ruling 2026-12-20: **accept the two 🟠 as known
limits 5 and 6** (planned fix #6074), fix the 🟡, merge after this round with no review 14. The two 🟠 are recorded under Known
limits above with their figures; they are not fixed. Measurements below are against `9cbb008e` (the head the reviewer read),
with the pass-13 reviewer's generators (`listsfam`, `resid2`, `adv`, `g12`, `e3s`, `e3p`, `n11`, `fam7`) and the implementer's
harness, 200 books per family unless stated; worse = further from the truth than v4.

1. **🟡 1: V1″ taken** (`pdf.ts` `firstBack`; the reviewer's scratch mutant `V1pp-heads-one`). A back-matter heading before the
   first candidate `1` still counts as `firstBack` when the next non-blank line under it is a candidate `1`: a heading in front of
   numbered notes, as opposed to a front-matter line (`A note on sources`, a contents line) with prose under it. Word-titled
   chapters, `Notes`, then notes numbered from 1 in each chapter's group (known limit 1, per-chapter variant), worse than v4:

   | variant | `12fbf6aa` | `7baabd07` | `9cbb008e` | head |
   | --- | ---: | ---: | ---: | ---: |
   | groups under `Notes` | 72 | 44 | 72 | **44** |
   | with a `Bibliography` after | 71 | 39 | 65 | **39** |
   | under `Appendix` | 65 | 39 | 65 | **39** |
   | each group under its chapter's title | 65 | 41 | 65 | 65 |

   Exact counts in the first three rows go 10 / 10 / 10 to 13 / 14 / 16 of 200. **The untested case the reviewer named, a
   front-matter line directly above chapter 1's `1`, was measured before taking V1″** (`g14`: `Translator's Notes`, `A note on
   sources`, `Notes on the text`, `Glossary`, `Explanatory notes` or `Notes`, a blank line, then the numbered chapters; 200 books
   a row, 3 to 10 chapters, 0.3 / 0.7 of them with 1 to 5 sections; notes none / once / per chapter; chapters titled or not; 24
   rows). V1″ makes no book worse than v4 that `9cbb008e` did not (0 in every row), and the worse-than-v4 counts are equal to or
   below `9cbb008e`'s in every row (the rows with a blank line under the line are 0 at both; with no blank line they are equal
   at both except per-chapter notes, where V1″ is lower: 34 to 30 and 10 to 10 untitled, 30 to 25 and 14 to 12 titled). **It does cost accuracy where the line stands directly above chapter 1's `1` with a
   blank line between**: the book reads like `7baabd07` did, and 5 to 17 of 200 books are further from the truth than at
   `9cbb008e` in every such row (no notes 5 / 17, 11 / 17 titled; `Notes` once 5 / 17, 11 / 16 titled; per chapter 9 / 12, 8 / 14
   titled), none of them worse than v4. Both the gain and the cost are recorded; V1″ is taken because the bar is "no book worse
   than v4", and no book crosses it. Rows with no blank line under the line, and every other row below, do not change.
   `pdf.ts` header and inline comments describe it.
2. **🟡 2: V2′'s conditions pinned.** `lastIndexOf(1)` has a test now: `reads 3 chapters when the notes come in groups of 2, 4, 5, 6,
   7, 8, 9 and 10` (3 chapters, `Notes`, groups 1 to 2, 1 to 4 ... 1 to 10: `9cbb008e` reads 3, `indexOf` reads 1). **`every`
   cannot be pinned on the worse-than-v4 axis, and no case is added for it**: removing the `.every(...)` count check passes all
   261 cases. What it changes is exact counts, and it lowers them: with a first group that skips or repeats a number (`1, 1984, 3,
   4`, `1, 2, 2, 4`) the check keeps the book at 1 where the truth is 3 (pass 13's measurement). `T1` with one number skipped per group, exact: 199 to 179
   (`Notes`), 200 to 178 (`Sources`); with one duplicated, 190 to 179 and 188 to 172 (`adv` `B1t1Gap` / `B3t1Dup`, `7baabd07` against
   head; none worse than v4). The check is part of V2′ as designed; its price is recorded here.
3. **🟡 3: the header comment** (`pdf.ts` lines 101 to 105) described V2 ("a restart at 1 lies between the heading and the run's
   next member"); it now describes V2′ (the numerals between the heading and the next member count 1, 2 ... from the last 1
   there up to that member).
4. **🟡 4: the `g12` front-line rows** of fix round 11 are re-measured with one generator at `7baabd07` and `9cbb008e`
   (table in fix round 11; they read the same at the fix-round-12 head): 10 / 13, 17 / 13, 16 / 12, 19 down to 0 / 0, 8 / 1, 6 / 1, 2.
5. **Corrected records.** "Residue of V2′ ... the T1 ambiguity" (fix round 11, the release note's "the one exception", the PR
   body) was wrong: `P12-points-list-Sources` is known limit 6, not caused by the line or by V2′, and present at `3424efb7`
   and every ref since. The release note's "also when a heading-shaped line sits inside one of them, with or without a short
   numbered list under it" is now qualified by limits 5 and 6. The limit count in the release notes, `RELEASE_NOTES.md` and
   the PR body is six (was four).

**Tests** (`pdf-normalize.test.ts`: 261 cases, 6 new; `vitest run src/parsers src/routes/import` 1203 passed, 18 skipped, 30
files passed and 1 skipped; `pdf-real.test.ts` under the slow config 5/5; server `tsc --noEmit` and eslint on the two changed
files exit 0):
- `reads 3 chapters when the notes come in groups of 2, 4, 5, 6, 7, 8, 9 and 10` (`lastIndexOf`);
- `leaves the text alone when each chapter has a group of notes behind "Notes"` (V1″; 3 word-titled chapters, groups of 3, 8
  and 12; `9cbb008e` rewrote part of the groups);
- four characterisation tests for limits 5 and 6, each with a green control: 8 points with a list of exactly 3 items in point 3
  read as chapters, and with 4 items they do not (limit 6); 8 points with lists in six of them and a heading-shaped line above
  the list in point 4 read as chapters, and without the line they do not (limit 5). These pin what the reader does today, with a
  comment naming #6074; when #6074 lands they flip.

**Mutations** (scratch copies of this head, run on the 261-case file; the repo files are byte-identical before and after):
- V1″ off (`firstBack` as at `9cbb008e`, `i > firstOne` only): `Tests 1 failed | 260 passed (261)`, `leaves the text alone when
  each chapter has a group of notes behind "Notes"`.
- `lastIndexOf(1)` to `indexOf(1)`: `Tests 1 failed | 260 passed (261)`, `reads 3 chapters when the notes come in groups of 2, 4,
  5, 6, 7, 8, 9 and 10`.
- the `.every(...)` count check removed: `Tests 261 passed (261)` (see 2 above; no case can fail on it).
- the V1 freeze off altogether (`firstBack` never taken): `Tests 9 failed | 252 passed (261)`, the 7 last-chapter-sections cases
  of fix round 10, the V1″ case and the limit-5 pin.
- the scratch rule "a numeral is the next section only when 200 or more characters follow the previous one" (the fix rejected
  for limit 6): `Tests 1 failed | 260 passed (261)`, the limit-6 pin.

**Measurements** (`9cbb008e` against this head; every row not listed is identical, byte for byte in the implementer's logs).
Only the per-chapter-notes word-titled rows and the `g14` rows above change:

| Family | `9cbb008e` | Head |
| --- | ---: | ---: |
| `e3s` (points, a line, a 2 to 6 item list; books the line makes worse than v4, 400 each): random 30 to 60 / longest first / random 20 to 60 / a single `1` / random 40 to 56 | 1 / 0 / 0 / 0 / 0 | 1 / 0 / 0 / 0 / 0 |
| `e3n`, `e3p` (random 30 to 60 / longest first / 20 to 60 / 40 to 56, 400 each) | 1; 4 / 7 / 1 / 0 | 1; 4 / 7 / 1 / 0 |
| `T1` (`Notes` / `Sources` / `Appendix`), exact | 200 / 200 / 200 | 200 / 200 / 200 |
| `T1` labelled, exact | 200 / 199 / 200 | 200 / 199 / 200 |
| `C0L`, exact | 178 / 177 / 174 | 178 / 177 / 174 |
| `C1L`, exact | 179 / 165 / 171 | 179 / 165 / 171 |
| `T4` by part / per chapter, exact | 29 / 79 | 29 / 79 |
| `X1`, worse than v4 | 105 | 105 |
| `pbc` `C1` / `C2`, notes under `Part` headings / none / one run, exact | 183 / 185 / 180, 32 / 29 / 24 | same |
| `g12` (front line, none, notes none / once / per, 0.3 / 0.7 sectioned), worse than v4 and further than `12fbf6aa` | see fix round 11 | identical, no row differs |
| `adv` `A1` to `A3` (epigraph and front-line layouts, notes none / once / per) | 0 worse than v4 in all nine | identical |
| word-titled chapters then notes / an appendix / `Part N`-titled sections then notes (known limit 1, `fam7`), worse than v4 | 32 / 31 / 198 | 32 / 31 / 198 |
| word-titled chapters, notes per chapter, `Notes` / `Notes` then `Bibliography` / `Appendix` (known limit 1), worse than v4 | 72 / 65 / 65 | **44 / 39 / 39** |
| the same with each group under its chapter's title | 65 | 65 |
| `listsfam` (known limit 5): random 30 to 60 / longest first / random 40 to 56 (400 each) | 9 / 21 / 41 | 9 / 21 / 41 |
| `resid2` (known limit 6): random 30 to 60 / longest first / 20 to 60 / 40 to 56 / longest first, four-sentence items (400 each) | 74 / 183 / 50 / 269 / 114 | 74 / 183 / 50 / 269 / 114 |
| the implementer's p6 / p6r / p7r / p8r harness: 171 rows of 200 books, worse than v4 / exact summed | 536 / 11,524 | 536 / 11,524, no log differs |

No row gains a book worse than v4: in the rows where this head reads differently from `9cbb008e` (the per-chapter-notes
`adv` rows and the 24 `g14` rows) the paired count of books worse than v4 with this head and not with `9cbb008e` is 0 in each.
Known limits 5 and 6 are not changed by this round; their figures are re-measured at this head and equal `9cbb008e`'s. The
`resid2` figures for the first two layouts also equal `1998e177`, `c1e4ac87`, `b36f8f9f`, `3424efb7`, `12fbf6aa`; v4 is the baseline of
that probe.

**Real PDFs.** All 91 distinct PDF files of the earlier rounds' directories (every file named in fix round 11's 83-row run is among
them) were re-read with the real `parsePdf` at `9cbb008e` and at this head: no file changes.

**Library re-run** (`6046-library-sweep.mjs`, the same 84 PDFs, saved as `after-fixround12`; book numbers only): identical to
`after-fixround11` book by book (#46 39, #47 46, #56 52; v4 2, 4 and 8, EPUB 8, 8 and 198). Only #46, #47 and #56 change from the
baseline; #46 and #47 are the accepted ones. No book is further from its EPUB's count than v4 except #46 and #47. Aggregates,
before / after: PDF count equals the EPUB's 14 / 14, within +-1 of it 23 / 23, EPUB has 3 or more chapters and PDF at most half
36 / 34, largest chapter over 50% of the text 36 / 34, single chapter 18 / 18.

**Found and not fixed (decisions owed, all inside #6074's scope).** Limits 5 and 6 above. Nothing else was found.
