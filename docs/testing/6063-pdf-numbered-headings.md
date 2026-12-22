# #6118 - PDF numbered, wrapped and mid-page headings: library sweep

**Outcome: the bar holds at extractor version 8.** No library book reads further from its EPUB
chapter count than at version 7, 2 read closer, and every count matches the reference. Plan:
[305](../features/305-pdf-numbered-headings.md). Books are referred to by sorted index only; no
title, author, file name or excerpt is recorded.

The sweep was run at `7c4ab661`, before the review fixes to the half-of-the-titles check
(`3c6428c2`) and to step 1, the outline step (`de47fb10` through `674b15b3`), and was not re-run.
The counts still stand. The first fix makes that check compare the titles the reference compares,
and the reference's counts already matched. Step 1 still returns either the strict or the wrapped
result, and the 7 books decided there have equal version 7 and version 8 counts, with no wrapped
match.

## Method

[`6046-library-sweep.mjs`](6046-library-sweep.mjs) ran over the owner's library at extractor
version 7 and then at version 8, on the same box, each split over 4 processes
(`SWEEP_SHARD=i/4`). 84 PDFs; 81 have a sibling EPUB that parsed, and are compared with its
chapter count. Book #27 is not a valid PDF and is skipped in both runs; 2 books have no EPUB.
Parse times are left out, since the processes ran side by side. Outputs:
`C:\Claude\castwright-corpus\6118-calibre-sweep\{v7,v8}`.

The sweep's `path` column at version 8 adds `outline-joined`, `outline-stripped` and `anywhere`,
each named only when `parsePdf` takes that result.

## Result: zero worse, 2 closer

| (n = 81) | version 7 | version 8 |
|---|---|---|
| exact | 14 | 14 |
| within 1 | 23 | 23 |
| closer than version 7 | | 2 |
| same distance | | 79 |
| **worse than version 7** | | **0** |

Only these two counts changed, as `#N v7 -> v8 (EPUB)`:

- #19 27 -> 100 (105), headings anywhere on the page;
- #57 6 -> 9 (22), an outline trusted only with wrapped headings.

## Reference diff

Compared with [`6063-reference/results-by-book.csv`](6063-reference/results-by-book.csv): version 7
with the `v7` column, version 8 with `v8_expected`. **0 mismatches** over its 83 books, and the
EPUB counts match too. The remaining PDF is #27, which does not parse.

## Known limits

1. **Front pages become chapters.** A title line or printed contents list in the chapter style can
   become a short chapter of its own. The user can exclude it.
2. **A style shared with sections.** Bold section headings in the chapter style, far enough apart,
   become chapters. The gates and the more-than-2 rule are the only guards.
3. **Headings that are not bold**, or under 1.2x body size, are still missed mid-page.
4. **Headings of four or more lines**, or too long for a chapter label (about 108 characters), are
   not split; their chapter merges into the one before. Nor is a heading split by a blank line.
5. **Stripping can expose front matter.** `1. Introduction` or `12. Notes` becomes a title the
   front-matter filter knows, so that entry is dropped and its text joins its neighbour.
6. **A running head that repeats a wrapped title on one line** can win over the heading itself.
7. **A book that gains 2 chapters or fewer** keeps the version 7 result.
8. **Large plain display text** used at least twice and far apart, such as pull quotes or Part
   titles, makes the mid-page rule decline. The book then reads as at version 7.
9. **Numbered Part bookmarks** over bold mid-page chapters can win over the mid-page headings and
   hide the chapters.
10. **Count, not boundaries.** The library bar counts chapters.
11. **A bookmark title printed only in a contents list** that has a wrapped row: the book keeps its
    version 7 split.

Rule A (one number stripped) touches no library book, since none has numbered bookmarks. Its
evidence is the generated fixtures and the reporter's PDF-2 (plan 305, "Measured"). The reporter's
two files are re-checked on the merged code; #6063 stays open until then.
