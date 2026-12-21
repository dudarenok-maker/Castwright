# #6088 - PDF typography tier at chapter level: library sweep

**Outcome: version 7 switches the typography tier on, at chapter level only.** A PDF with no
usable outline is split at the chapter-level headings of one heading style (page-top candidates,
one style chosen by its spacing, 2 to pages/2 chapters), and the result is kept only when it
adds more than 2 chapters (`TYPO_DEFAULTS.bandChapters`), and always more than the non-typography result found. Plan:
[304](../features/304-pdf-typography-chapter-level.md). Books are referred to by sorted index
only; no title, author, file name or excerpt is recorded.

## Method

[`6046-library-sweep.mjs`](6046-library-sweep.mjs) ran over the owner's library, once at
extractor version 6 (`before`) and once at version 7 (`after`), one after the other on the same
box. 84 PDFs; 81 have a sibling EPUB that parsed, and are compared with its chapter count. Book
#27 is not a valid PDF (`Invalid PDF structure.`) and is skipped in both runs; 2 books have no
EPUB. Each row now also records `parseMs`, the wall time of the PDF parse alone, and the
`path` column reads `typography` for a book whose candidate selection passed the trust ratio
(the band is applied afterwards, in `parsePdf`, so a `typography` row can still keep the
non-typography result). Outputs: `C:\Claude\castwright-corpus\6088-calibre-sweep\{before,after}`.

## Result: zero worse, 11 closer

| | before (v6) | after (v7) |
|---|---|---|
| exact | 14 | 14 |
| within 1 | 23 | 23 |
| closer than before | | 11 |
| same distance | | 70 |
| **worse than before** | | **0** |

The bar holds: no book reads further from its EPUB's chapter count than at version 6, and only
these 11 counts changed at all.

Closer, as `#N before -> after (EPUB)`:
#18 3 -> 74 (76), #19 7 -> 27 (105), #20 5 -> 9 (60), #21 3 -> 75 (78), #22 6 -> 9 (90),
#33 1 -> 12 (29), #48 2 -> 82 (88), #50 1 -> 6 (32), #52 2 -> 31 (22), #54 25 -> 29 (32),
#82 26 -> 29 (89).

Two rows deserve a note. #52 went from 2 to 31 against 22: closer (distance 20 to 9) but past
the true count. Most of the 11 are still far from the true count (for example #19 reaches 27 of
105): the bar is "never worse", not "right".

### Amendment 2026-12-21: the tier only ever adds chapters (owner-approved)

Re-sweeping with the single-letter exclusion alone (plan 304, amendment 1) put book #56 at 17
against an EPUB of 198: it had read 52 at version 6 (the numeral path), and with drop-cap lines
no longer chosen as the chapter level, the next style took the typography path and lost chapters.
That was one book worse, so the bar failed. Owner ruling (option 2): the typography result is used
only when its chapter count is **strictly greater** than the non-typography result's, applied after
the band check (both must allow it); otherwise the version-6 result stands, text and titles
included. Re-sweep at that head, same method, same box: **0 worse, 11 closer (the same 11 books and
counts as above), 70 unchanged; exact 14, within 1 of 23 (n = 81); #56 is back at 52** (typography
path found fewer chapters, so the numeral result stands). Pinned by `keeps the non-typography result
when typography finds fewer chapters, even outside the band` in `pdf-typography-tier.test.ts`; with
the strictly-greater condition removed it fails (three typography chapters returned where the
non-typography reading has seven). The parse-time figures above were measured before this change
and are not re-measured (the guard adds no work).

## Reference diff

The reference (`6088-reference/results-by-book.csv`) after band 2 is the `A0` column when it is
non-blank and differs from `v5` by more than 2, else `v5`. Over its 74 books the built count
matches in 73. **1 mismatch:**

- **#38 reference 11 -> built 4.** The detector picks 12 heading candidates on 12 distinct
  pages, but the outline locator finds 0.75 of them in the text, under `OUTLINE_TRUST_RATIO`
  (0.8), so the tier declines and the book keeps its version-6 count of 4 (EPUB 18). It is not
  worse, but it is one of the reference's 12 closer books that does not reach 11 here. The likely
  cause is #6074's locator review fixes after the spike (`562172ac`, `10009a21`), which the
  typography branch reuses; this was not bisected here. It is the reason this sweep shows 11
  closer where the spike measured 12.

## Parse time

Every non-outline PDF now pays a per-page font read. Wall time of `parsePdf`, per book, same box,
runs back to back:

- median over all 83 timed books: 1.89 s before, 3.87 s after (2.05x); total 180 s before,
  435 s after;
- median ratio over the 76 books that do not take the outline path: 2.27x; the 7 outline books
  are unchanged (0.96x to 1.27x), since the font read is skipped when the outline applies;
- worst per-book ratio: #64, 0.45 s -> 2.13 s (4.71x); next #59, 5.3 s -> 20.9 s (3.96x);
- 63 books are over 2x and 8 over 3x. The longest single parse after is 22.3 s (#22, 8.0 s
  before).

This is a one-off cost at import (and at any re-read at version 7), not a per-playback cost.

## Known limits

1. **Tuned on this library.** The band equals the largest margin among the worse books of the
   spike's variant R3G, and this sweep re-measures the same library. The band also gives up
   small real gains (#60 went 12 to 13 against a true 17, and keeps 12).
2. **Title page as chapter 1.** A title line in the chapter style at the top of page 0 becomes
   chapter 1; a numbered title also takes chapter 1's slot.
3. **Part over chapters.** When `Part` headings are the largest qualifying style, the rule picks
   the Parts.
4. **Shared styles.** When chapter and section headings share one style, page-top is the only
   separation, and it is incomplete.
5. **Count, not boundaries.** The bar counts chapters, not where they begin: some changed books
   open on a short front-matter chapter or carry chapters under 500 characters.
6. **Import cost.** Roughly double the parse time for a PDF with no outline (above).
7. **Floated drop caps leave the letter displaced (#6102).** A line of one letter (`\p{L}`) is never
   a heading candidate (plan 304's amendment of 2026-12-21, owner-approved), so a decorative drop
   cap is not chosen as the chapter level. `\p{L}` also matches Han, kana and Hangul, so a
   one-character CJK heading is never a candidate either: kanji-numeral heads `一`..`十` drop out and
   one-kanji titles make the tier decline. The strictly-greater guard means such a book falls back
   to v6 and never reads worse. A floated drop cap (CSS `::first-letter { float: left }`)
   is painted before its chapter's heading, so the text reads `T`, `The Lantern Road`,
   `hat morning...`. Chapters split at their real titles, but the letter is not put back: a
   chapter's body starts mid-word, the letter trails the previous chapter, and the text before
   the first heading is a one-character front chapter. Re-joining is follow-up #6102. CSS
   `initial-letter` drop caps extract in reading order and are unaffected. Pinned by the two
   synthetic fixtures `structure-typography-dropcap.pdf` and `structure-typography-dropcap-roman.pdf`
   (openers I/M/L/D/C, which a bare-numeral read takes for numerals).

#6063 (titled `N. Title` headings) is not fixed here and stays open.
