# #6074 - PDF chapters from the outline: fixtures, sweep and calibration

**Outcome: version 6 ships the outline tier only.** A PDF with a trusted bookmark outline
is split at its outline; every other PDF reads exactly as at version 5. The typography tier
(heading size and bold) was built and wired, then held back by the owner (ruling 2026-12-20,
follow-up #6088) because the library sweep showed it moves 23 of 81 books further from their
EPUB's chapter count. `readTypographyLines` and `detectTypoHeadings` stay in
`server/src/parsers/pdf-structure.ts`, with their pure unit tests, for #6088.

## Fixtures

[`6074-make-structure-fixtures.mjs`](6074-make-structure-fixtures.mjs) generates five small PDFs
into `server/src/parsers/__fixtures__/` from Castwright-owned text only, as HTML rendered to
PDF: three with a bookmark outline (`structure-outline-notes`: four chapters and a Notes section of
short numbered notes; `structure-outline-parts`: two Parts holding three untitled numbered
chapters each; `structure-outline-sections`: a first chapter holding five numbered sections) and
two without an outline (`structure-typo-notes` and `structure-typo-sections`, the same shapes with
headings 1.5 times body size and bold). Each is a shape the version-5 numeral heuristic gets wrong. At
version 6 the three outline fixtures pass in `pdf-real.test.ts`; the two typography fixtures
stay `it.fails` with a `// #6088` comment, since no tier reads them any more.

## Sweep method

[`6046-library-sweep.mjs`](6046-library-sweep.mjs) parses each PDF in the owner's Calibre
library and compares its chapter count with the sibling EPUB's. Library root comes from
`CALIBRE_LIBRARY_DIR`, output goes to `SWEEP_OUT_DIR`; books are only ever referred to by
their sorted index, and no title, author or file name is recorded. It is read-only on the
library. `SWEEP_EXTRACTOR_VERSION` runs it at an earlier extractor version, and each row now
records the path that produced the count (outline / numeral / none), the outline trust ratio
and the detected body size (numbers only), and `typoHeld` (the typography tier would have
applied; informational, it is not a path `parsePdf` takes).

Before = extractor 5. After = extractor 6 with the typography tier (the first calibration
run). After, outline only = extractor 6 as shipped. 84 PDFs swept: 82 have an EPUB count, but
#27 is an invalid PDF ("Invalid PDF structure.") with no PDF count, so 81 are compared; 2 have
no EPUB count (#2, #43). No online-only files were reported. The figures below were measured
at head `ae5d2609` (the outline locator after the exact-before-prefix, null-anchoring,
label-skip, restore-by-heading, same-page-neighbour, contents-block, folded-title-restore and
over-long-title fixes); the earlier
`after-outline-only` run was at an older head, and the PR's earlier "82 compared" is the
82 books that have an EPUB count, #27 included.

## Result as shipped (outline only, 81 compared)

Acceptance bar: no book further from its EPUB count after than before. **Zero books are
worse.**

| | exact | within +-1 | one chapter over 50% of text |
| --- | ---: | ---: | ---: |
| before (v5) | 14 | 23 | 34 |
| after, outline only (v6) | 14 | 23 | 34 |

| path | books | closer | same | worse |
| --- | ---: | ---: | ---: | ---: |
| outline | 7 | 2 | 5 | 0 |
| numeral | 3 | 0 | 3 | 0 |
| none | 71 | 0 | 71 | 0 |

Books whose count changed: #6 (108 -> 109, EPUB 115) and #71 (65 -> 66, EPUB 70), both closer.
Both are on the outline path. #71's outline places every entry again (ratio 1): its title-page
author line sits directly above the book-title line, which the earlier adjacent-pair rule read as
a contents row; the contents-block rule needs three titles in a run, so it no longer does. #71's
extra chapter is its title page split off as its own chapter, not a recovered chapter boundary. #4
takes the outline path at the same count as v5. The outline tier trusts 7 of the library's
outlines; most books carry none. This is a small, safe gain: the library's dominant under-splits (no outline) are not fixed here.

### Known limits of the contents-block rule

A contents block is a run of at least three outline titles, in outline order, on one page, with a
uniform gap between rows of either no line or exactly one short line (60 characters or less). It is
skipped as a contents list. These shapes are not caught, or are caught wrongly, and give the
pre-rule outcome (a story merges into the previous chapter's body or takes the contents rows):

- (a) bylines on only some contents rows;
- (b) two lines between rows (author line plus page number);
- (c) a two-entry outline whose contents list is on the first entry's page;
- (d) three real headings stacked on one page (a part title plus two short headings) read as a
  contents block, merging a story into the previous one. The adjacent-pair rule did the same.

Impact: only continuous-flow PDFs where a story starts on the contents page. No text is lost; only a
chapter boundary or title is wrong. The uniform-gap rule was chosen on purpose: a per-row 0-or-1 gap
would catch (a) but widens the stacked-heading false positive in (d) and breaks the map-page case.

### The #6063 books

#60: 12 -> 12 (EPUB 17). #61: 5 -> 5 (EPUB 11). #63: 5 -> 5 (EPUB 5). All three read as at
version 5, so none is further from its EPUB than main; #60 and #61 stay short of it. The
titled numbered headings (`N. Title`) of #6063 move to #6088.

## Why the typography tier was held back

With the tier wired (extractor 6, `sizeRatio` 1.2, `runningPages` 0.3), 54 books took the
typography path: 23 closer, 8 same, 23 worse. Outline (7 books: 2 closer, 5 same, 0 worse) and
none (20 books, all same) had no worse books. All 23 worse books were on the typography path.

| trial | sizeRatio | runningPages | exact | closer | same | worse |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| current | 1.2 | 0.3 | 7 | 25 | 33 | 23 |
| t1 | 1.3 | 0.3 | 8 | 25 | 34 | 22 |
| t2 | 1.5 | 0.3 | 9 | 25 | 36 | 20 |
| t3 | 1.2 | 0.5 | 7 | 25 | 33 | 23 |
| t4 | 1.5 | 0.2 | 9 | 25 | 36 | 20 |
| t5 | 2.0 | 0.3 | 8 | 24 | 37 | 20 |

(Whole library, closer/same/worse against v5.) The floor is 20 worse at every `sizeRatio`
from 1.5 up, and `runningPages` has no effect from 0.2 to 0.5. The worse books are not a
threshold problem: typography reads far more heading-shaped lines than the EPUB has chapters
(a recurring large or bold line per section: #53 41 -> 350, EPUB 42; #58 30 -> 262, EPUB 51;
#76 60 -> 543, EPUB 16; #52 2 -> 150, EPUB 22), or too few where chapters carry no size or bold
cue (#56 52 -> 21, EPUB 198). Raising `sizeRatio` does not remove them. A threshold that trades
one book for another is an owner decision, which was taken: hold the tier back (#6088).
`OUTLINE_TRUST_RATIO` was not trialled: the worse books are on the typography path, where
most have no outline, so the gate does not decide them.

## Thresholds

`OUTLINE_TRUST_RATIO` stays 0.8, and `TYPO_DEFAULTS` (`sizeRatio` 1.2, `runningPages` 0.3) are
unchanged: nothing in the sweep gave a reason to move them, and the typography ones no longer
affect `parsePdf`.
