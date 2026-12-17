# #6046 - PDF chapter under-detection: reproduction attempt

**Outcome: not reproduced.** No PDF made from a Project Gutenberg book lost chapters
relative to the same book's TXT, so there is no fixture, no `it.fails` test and no
fix recommendation yet. The reporter's file is needed (see "What would unblock this").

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

## Why this is blocked, not done

The brief's method (step 5) says not to invent a reproduction. Three explanations remain for
the report, and none can be settled without the reporter's file:

- The reporter's PDF has a producer or layout none of the four routes above emit (for
  example an OCR'd scan, a Word export with headings set as inline runs, or letter-spaced
  small caps that pdf.js emits as separate items).
- The reporter's TXT had headings the PDF text does not carry in `CHAPTER N` form (typeset
  as `Chapter` + number in two text runs, an image, or a drop cap).
- The reporter's book is a roman-numeral-only one (item 3) and its TXT only looked correct
  (for example a hand-edited TXT with `Chapter I` headings).

## What would unblock this

Any one of: the reporter's PDF (or a page range around two chapter starts), or the title and
edition of the book and how they made the PDF. With the file, the next step is the dump in
method step 4: three lines either side of each expected heading, run through `parseText`.

## Not changed

No source file, fixture or test was touched. `pdf.ts` still passes the whole extracted text to
`parseText`; the only code added is the PDF-making script.
