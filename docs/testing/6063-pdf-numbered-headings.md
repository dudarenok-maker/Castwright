# #6063 - PDF chapter headings of the shape `N. Title`

## The shape

Measured by a cloud check on two calibre-converted PDFs from a community user (no text, titles or files from them are kept here). Each book has an unnumbered intro and 24 numbered chapters, yet imports as 2-3 chapters on `main` and on PR #6061 alike.

- Each chapter opens with `<number>. <Title>` on one line (14-51 characters).
- In pdf-parse's extracted text that line has **no blank line before or after it**: it sits between the previous chapter's last paragraph and the next chapter's first paragraph.
- One PDF opens with a contents list of the same `N. Title` lines in order, before any body text.
- `CHAPTER_HEADING_RE` and `BARE_NUMBERED_HEADING_RE` in `server/src/parsers/text.ts` do not accept the line, and #6061's `normalizePdfText` pass only rewrites bare numeral lines, so it never fires.

## The fixture

`docs/testing/6063-make-numbered-fixture.mjs` generates `server/src/parsers/__fixtures__/numbered-heading-run.pdf` (about 67 KB) with headless Chromium, following `6046-make-fixture.mjs`. All text is generated from a small invented word pool; nothing comes from a real book. It has:

- a contents list of 8 `N. Title` lines, then a two-sentence unnumbered intro;
- 8 chapters, each opening with a bold 13pt `N. Title` line with no margin, padding or page break, followed by four paragraphs (about 1,600 characters each).

Run `node docs/testing/6063-make-numbered-fixture.mjs` to regenerate. The page margins (22 mm) are tuned so that no heading falls at a page boundary, where pdf-parse would insert a blank line; changing text or margins means re-running the check below.

## Shape check (pdf-parse 2, `getText({ pageJoiner: '' })`)

Every `N. Title` line, lengths and booleans only (rows 1-8 are the contents list, 9-16 the body headings):

| # | line | len | prevBlank | nextBlank |
|---|------|-----|-----------|-----------|
| 1 | 0 | 20 | false | false |
| 2 | 1 | 26 | false | false |
| 3 | 2 | 18 | false | false |
| 4 | 3 | 18 | false | false |
| 5 | 4 | 21 | false | false |
| 6 | 5 | 19 | false | false |
| 7 | 6 | 26 | false | false |
| 8 | 7 | 21 | false | false |
| 9 | 12 | 20 | false | false |
| 10 | 30 | 26 | false | false |
| 11 | 50 | 18 | false | false |
| 12 | 70 | 18 | false | false |
| 13 | 90 | 21 | false | false |
| 14 | 110 | 19 | false | false |
| 15 | 129 | 26 | false | false |
| 16 | 148 | 21 | false | false |

## Current result

`parsePdf` on the fixture at the current extractor version returns **1 chapter** (`Chapter 1`, 13,347 characters). The expected count is 8 (or 9 if the intro is kept as its own chapter), so the whole book is merged into one chapter.

`pdf-real.test.ts` carries the case as `it.fails` (marked `// #6063`); the parser fix in #6065 turns it into a plain `it`.

## The fix (#6065, extractor version 6)

`normalizePdfText` in `pdf.ts` gains a titled-run pass (`rewriteTitledRuns`) that runs after #6046's bare-numeral pass and only when that pass rewrote nothing, so a text #6046 reads keeps exactly its version-5 output (no known limit of #6046 gets worse). The library sweep below was measured before this ordering was fixed (the titled pass ran first); it was not re-run. It reads lines of the shape `N. Title` (title starts with a letter, at most 59 characters, no ending `.,;:!?`), chains them ascending by 1 from 1, keeps a chain of at least 3 whose median spacing is at least 200 characters (a contents list or a numbered list in prose has almost none), and rewrites each member to `Chapter N: Title` between blank lines. It runs only at extractor version 6; a book pinned to 5 or below keeps its text. The fixture now splits into 8 chapters plus the intro, and `pdf-real.test.ts` carries the case as a plain `it`.

## Library sweep (aggregates only; 81 PDFs with an EPUB count)

| | exact EPUB count | within +-1 | one chapter over 50% of text |
|---|---|---|---|
| before | 14 | 23 | 34 |
| after | 13 | 22 | 32 |

Two books moved further from their EPUB's count (book #61: 5 -> 32 against 11; book #63: 5 -> 29 against 5). Both carry the target shape (a run of 24 and of 27 `N. Title` lines ascending from 1, about 25,000-30,000 characters apart, one contents list); the EPUB count may be the one that is off. The owner accepted both after an EPUB text check (see below).


### Owner decision on books #61 and #63 (2026-12-19): EPUB TOC coarser than its text

The owner asked for the EPUB text to be checked before deciding. Counts only, no titles or text:

- **book #61** (EPUB count 11): the EPUB text carries 27 body `N. Title` heading lines ascending from 1, spread over eight of its chapters (3-5 per chapter), plus a 27-line contents list in its last chapter. The PDF's 27 headings match. EPUB TOC coarser than its text; the new PDF count is right.
- **book #63** (EPUB count 5): the EPUB text carries the 24-entry contents list (all within about 370 characters) at the head of its second chapter, and the same 24 titles appear inline in the body text after it (each at least once), but not as separate heading lines, so the EPUB's own chapter split merges them. The PDF's 24 chapters are 18,000-37,000 characters each. EPUB TOC coarser than its text; the new PDF count is accepted. Evidence is weaker than for #61 (headings merged into running text, not on their own lines).

Both are recorded in the aggregates as "EPUB TOC coarser than its text". No tightening was needed, so book #60's gain (12 -> 19, EPUB 17) is kept.
