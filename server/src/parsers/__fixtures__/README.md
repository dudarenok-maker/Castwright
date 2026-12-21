Binary fixture for `epub.test.ts`. Regenerate with:

    node scripts/gen-parser-fixtures.mjs   (from the repo root)

`outline-sample.pdf` backs `pdf-real.test.ts`; `pdf.test.ts` mocks pdf-parse instead.

`gutenberg-alice-bare-numeral.pdf` / `.txt` (public domain, Project Gutenberg #11,
chapters I-IV with the headings rewritten to bare numerals) back the #6046 case in
`pdf-real.test.ts`. Regenerate with `docs/testing/6046-make-fixture.mjs`.

`structure-outline-notes.pdf`, `structure-outline-sections.pdf`, `structure-outline-parts.pdf`
(embedded document outline) and `structure-typo-notes.pdf`, `structure-typo-sections.pdf` (no
outline, heading typography only) are Castwright-generated shapes for #6074, asserted in
`pdf-real.test.ts`: the three outline fixtures pass, the two typography fixtures stay `it.fails` because they are only 3 pages, too short for the chapter-level typography gate (the 16-page fixture below carries that tier). Regenerate with `docs/testing/6074-make-structure-fixtures.mjs`.

`structure-typography-chapters.pdf` (#6088) is a Castwright-generated 16-page PDF with no outline: 8 chapters at 18 pt bold, each starting a new page with about 4,000 characters of body, and a bold 14 pt section heading inside each chapter below the page top. All text is invented, built from the small word pool in the generator (no real book text). It is large enough for the chapter-level typography gate. Regenerate with `docs/testing/6074-make-structure-fixtures.mjs`; re-running changes only the PDF `CreationDate`/`ModDate` timestamps (Chromium stamps them), so the bytes are not identical across runs but the content is.

`structure-typography-dropcap.pdf` and `structure-typography-dropcap-roman.pdf` (#6088 review) are the same 16-page book with a floated 44 pt drop cap (`::first-letter`) on each chapter's first paragraph; the second opens every chapter on a letter a bare-numeral read takes for a roman numeral (I, M, L, D, C). Synthetic text only. Chromium paints the floated letter before the heading, so the text layer reads the letter, the title, then the rest of the word. Asserted in `pdf-real.test.ts`. Regenerate with `docs/testing/6074-make-structure-fixtures.mjs` (set `CHROMIUM_EXECUTABLE` when playwright's own Chromium is not installed).
