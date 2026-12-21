Binary fixture for `epub.test.ts`. Regenerate with:

    node scripts/gen-parser-fixtures.mjs   (from the repo root)

`outline-sample.pdf` backs `pdf-real.test.ts`; `pdf.test.ts` mocks pdf-parse instead.

`gutenberg-alice-bare-numeral.pdf` / `.txt` (public domain, Project Gutenberg #11,
chapters I-IV with the headings rewritten to bare numerals) back the #6046 case in
`pdf-real.test.ts`. Regenerate with `docs/testing/6046-make-fixture.mjs`.

`structure-outline-notes.pdf`, `structure-outline-sections.pdf`, `structure-outline-parts.pdf`
(embedded document outline) and `structure-typo-notes.pdf`, `structure-typo-sections.pdf` (no
outline, heading typography only) are Castwright-generated shapes for #6074, asserted in
`pdf-real.test.ts`: the three outline fixtures pass, the two typography fixtures stay `it.fails` (held back for #6088). Regenerate with `docs/testing/6074-make-structure-fixtures.mjs`.

`structure-typography-chapters.pdf` (#6088) is a Castwright-generated 16-page PDF with no outline: 8 chapters at 18 pt bold, each starting a new page with about 4,000 characters of body, and a bold 14 pt section heading inside each chapter below the page top. All text is invented, built from the small word pool in the generator (no real book text). It is large enough for the chapter-level typography gate. Regenerate with `docs/testing/6074-make-structure-fixtures.mjs`; re-running changes only the PDF `CreationDate`/`ModDate` timestamps (Chromium stamps them), so the bytes are not identical across runs but the content is.
