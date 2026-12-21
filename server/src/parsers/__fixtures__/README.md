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
