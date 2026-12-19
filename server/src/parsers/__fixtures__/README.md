Binary fixture for `epub.test.ts`. Regenerate with:

    node scripts/gen-parser-fixtures.mjs   (from the repo root)

`outline-sample.pdf` backs `pdf-real.test.ts`; `pdf.test.ts` mocks pdf-parse instead.

`gutenberg-alice-bare-numeral.pdf` / `.txt` (public domain, Project Gutenberg #11,
chapters I-IV with the headings rewritten to bare numerals) back the #6046 case in
`pdf-real.test.ts`. Regenerate with `docs/testing/6046-make-fixture.mjs`.
