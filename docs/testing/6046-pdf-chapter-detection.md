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
  it, or the chain goes on beyond it and a restart comes later in the text. Where readings differ,
  the chain that leaves the fewest numerals unexplained wins, then the longer one. Chains are
  taken fewest-unexplained first, earliest first; one overlapping an accepted chain is dropped.
  A chain that opens after another's last opener, within a typical chapter of it, and is shorter,
  at least twice as tightly spaced, or starts within half of its own spacing of that opener, is
  that chapter's own sections and is dropped. The test
  only applies to a chain that opens after the other, and it is applied both ways, so a section
  chain taken first is given up when the opener chain turns out to hold it. A book that restarts
  at 1 per part can get a chain per part, but not always (see the parts limit below). Numbered points or recipe steps shorter than 3,000 characters on average
  are not read as chapters; longer ones cannot be told from short chapters and are.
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
    read as extra chapters: the sections run on into the openers k+1 ... n, giving n + k chapters
    for k = 3, 4, 5 (`Chapter 1, 2, 3, 1, 2, 3, 4, ...` for k = 3); for k = 2 it is n + 1. Other chapters with sections are fine, and on a
    mostly section-less generator (20% of chapters with 2 to 4 sections) 191 of 200 books are right.
  - A last chapter whose opening, before its first section, runs longer than a typical chapter has
    its sections rewritten as extra chapters (14 section-less chapters, then a last chapter with a
    100-sentence opening and 4 sections: 19 chapters).
  - A last chapter with a short opening and as many long numbered sections as the book has
    chapters (a short book, 3 to 6 chapters) is read whole: the sections start right after the
    last opener, so they are taken for its sections. The same rule leaves a part of a multi-part
    book as bare numerals when it starts right after a part whose last chapter is shorter than
    half a typical one (a 15-sentence last chapter among chapters of 30 to 50 sentences, then 9
    more chapters: 7 chapters, not 16). That is an under-split, never worse than the unrewritten
    import; the owner's bar prefers it to the over-split the other way (3, 4 and 5 chapters read
    as 6, 8 and 10).
  - Parts that cannot be told from one stitched run: a part's openers 1 to n can be read as the
    sections of the previous part's last chapter followed by its own later openers. Since fix
    round 4 a later run that restarts at 1 is kept only when it has fewer members than the runs
    kept before it have together, or when a `Part N` / `Book N` / `Volume N` line stands within
    two lines above its 1. So an untitled second part that is as long as the first, or longer,
    is left as bare numerals, and a titled one is rewritten (on the seeded generators:
    untitled `parts` 17 of 200 exact, down from 56; untitled `partsSections` 9, down from 20;
    the same books with a `Part N` line above each part 56 and 26 of 200, unchanged). A part that
    is missed keeps its numerals as bare lines; the count never goes above the book's own chapters
    and never below the unrewritten import's.
  - Numbered notes or an appendix after the last chapter: a notes run with as many members as
    the chapters before it (or more) is left as bare numerals, so it cannot double the count; one
    with fewer members is still read as a run, so a book of n chapters and m < n notes reads as n + m
    (not worse than the unrewritten import, which finds 1, but not exact). 127 of 200 seeded notes
    books are exact, 0 worse than the unrewritten import (27 were worse before fix round 4).
  - A numbered list whose points are 3,000 characters or more apart (about a page and a bit) is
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

Library re-run (`6046-library-sweep.mjs`, same 84 PDFs, saved as `after-fixround4`): identical to
fix rounds 3 to 5, book by book. Only #46, #47 and #56 change from the baseline (#46 and #47 are the
accepted ones; #56 at 92 against the EPUB's 198, up from 8); no other book moves. No book is further
from its EPUB's count than at v4 except the accepted #46 and #47. Aggregates, before / after: PDF count
equals the EPUB's 14 / 14, within +-1 of it 23 / 23, EPUB has 3 or more chapters and PDF at most half
36 / 34, largest chapter over 50% of the text 36 / 34, single chapter 18 / 18.
