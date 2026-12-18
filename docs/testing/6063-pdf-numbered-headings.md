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
