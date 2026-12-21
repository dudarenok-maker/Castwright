---
status: active
shipped: null
owner: null
---

# PDF structural chapter detection (#6074)

> Status: active
> Key files: `server/src/parsers/pdf.ts`, `server/src/parsers/version.ts`, `server/src/parsers/pdf-normalize.test.ts`, `server/src/parsers/pdf-real.test.ts`
> URL surface: indirect, a parser change; the manuscript view shows the result
> OpenAPI ops: none

## Benefit / Rationale

- **User:** a PDF book splits into the chapters its author made. Today the numeral heuristic reads some books as one chapter, or reads numbered sections and notes as chapters, so a listener gets one long chapter or a wrong count.
- **Technical:** chapter boundaries come from structure the PDF already carries (the outline; heading typography was built and held back for #6088) before the numeral heuristic is tried.
- **Architectural:** the whole feature is gated on a new `MANUSCRIPT_EXTRACTOR_VERSION`, so a book pinned to an older version re-reads byte-identically.

## The problem

PR #6061 (#6046) added `normalizePdfText` in `server/src/parsers/pdf.ts` and set extractor version 5. Its numeral rule cannot tell a restart at 1 (numbered notes, numbered lists) from a chapter run. The shapes it reads worse than v4 are recorded as known limits in `docs/testing/6046-pdf-chapter-detection.md`:

- a last chapter whose numbered sections outnumber the book's chapters, followed by numbered notes with no back-matter heading (limit 4);
- numbered points that hold numbered lists, with a heading-shaped line above one of the lists (limit 5);
- a numbered point that holds a list of exactly as many items as the point's own number (limit 6);
- titled `N. Title` headings (#6063; PR #6069 closed unmerged by owner ruling 2026-12-20; moved to #6088).

The outline is the fix that shipped; heading typography and titled headings are held for #6088.

## Decisions (owner, 2026-12-19)

1. **pdfjs access.** Import `pdfjs-dist/legacy/build/pdf.mjs`, the one copy pdf-parse 2 already pins (`pdfjs-dist` 5.4.296, a single hoisted copy in `server/node_modules`). Add it as a direct `server/` dependency at exactly that version. Add a guard test that fails if pdf-parse ever resolves a different pdfjs-dist copy from the server's own: two copies in one process caused the old "API vN does not match Worker vM" crash. Text keeps coming from pdf-parse; pdfjs is used only for outline page destinations and for text items carrying font size and font name.
2. **Which outline entries are chapters.** Top-level entries count as chapters, after the existing front-matter filter (`isLikelyFrontMatterTitle`). Exception: a top-level entry whose title is a part label (`Part`, `Book` or `Volume`, followed by a number, numeral or number word) and which has 2 or more children. Its children become the chapters in its place. Nothing else is descended into, so numbered sections nested under a chapter stay inside that chapter.
3. **When the outline is trusted.** The outline drives the split only when at least 80% of its chapter entries can be located in the extracted text, in order. Locating an entry means finding its title on its destination page, or failing that on the next page, compared alphanumerically and case-folded. Otherwise the parser falls through to typography, then to the existing numeral heuristic. The 80% figure is calibrated in task 7 and may move, with the reason recorded. Typography means heading lines whose font is clearly larger than the book's body text (median by character count), or bold and on a line of their own. Running headers and footers that repeat on many pages are excluded. Thresholds are calibrated in task 7.
4. **Gating and order.** Everything is gated on a new `MANUSCRIPT_EXTRACTOR_VERSION`. `main` holds PR #6061 only, so it is 5 today and this chain's bump takes it to 6 (amendment, owner ruling 2026-12-20; the decision comment's "7" assumed #6069 had merged). Books pinned to 1-5 re-read byte-identically. Located headings are rewritten in the extracted text to `Chapter N: Title` on a line of its own with blank lines around it. The existing outline-title replacement then restores the outline's own titles.

## Acceptance interpretation

The issue names "the #6046 seeded families". The 200-book `fam.mts` / `last2.mts` harnesses in `docs/testing/6046-pdf-chapter-detection.md` were never committed. The committed stand-ins are:

- the seeded and fixed cases in `server/src/parsers/pdf-normalize.test.ts`;
- the #6046 and #6063 PDF fixtures in `pdf-real.test.ts`.

All of those must keep passing unchanged. In addition, the Calibre-library sweep (`docs/testing/6046-library-sweep.mjs`) must show no book further from its EPUB count than at the previous version, reported as aggregates and anonymised book numbers only. The characterisation tests "known limits 5 and 6, #6074" in `pdf-normalize.test.ts` pin today's reading and should flip when this lands. The five shapes from PR #6069's review pass 1 are required tests for the typography tier.

## Architectural impact

- **New seams:** an outline reader and a typography line reader behind `parsePdf`, each pure where possible and tried in order outline, typography, numeral heuristic.
- **Invariants preserved:** one pdfjs copy in the server process; text still comes from pdf-parse; books pinned to an extractor version below the new one re-read byte-identically.
- **Migration story:** none. The extractor version is already stored per book and drives re-parse.
- **Reversibility:** revert the version bump and the tiers are inert.

## Invariants to preserve

1. `MANUSCRIPT_EXTRACTOR_VERSION` in `server/src/parsers/version.ts` is 5 on `main` before this chain; only the final wiring tasks change it.
2. pdf-parse and the server resolve the same `pdfjs-dist` copy (guarded by a test from task 3).

## Test plan

### Automated coverage

- Vitest server (`server/src/parsers/pdf-normalize.test.ts`) - existing seeded cases pass unchanged; limits 5 and 6 characterisation tests flip.
- Vitest server (`server/src/parsers/pdf-real.test.ts`) - the #6046 and #6063 fixtures keep passing; new generated structure fixtures (task 2) cover outline, part labels and typography shapes.
- Vitest server - single pdfjs copy guard (task 3).
- Library sweep (`docs/testing/6046-library-sweep.mjs`) - no book further from its EPUB count.

### Manual acceptance walkthrough

On-box note: none owed. This is parser-only and is proved by fixtures and the library sweep.

## Chain

1. worktree + plan doc (this file);
2. generated structure fixtures + `it.fails` reproductions;
3. pdfjs pin + single-copy guard + outline reader;
4. outline chapter selection + location, pure;
5. outline tier wired into `parsePdf` at the new version;
6. typography line reader + heading detector, pure;
7. typography tier wired into `parsePdf` (held back from version 6 by the owner, see Ship notes);
8. calibration + library sweep + write-up + release notes;
9. verify;
10. supervise.

## Out of scope

Anything that is not PDF chapter splitting. EPUB, MOBI and text parsers are untouched.

## Ship notes

Status stays `active` until the verify child's PR merges; the SHA is left for it.

What shipped at extractor version 6 is the **outline tier only**: a PDF with a trusted bookmark
outline (at least `OUTLINE_TRUST_RATIO`, 0.8, of its chapter entries located in the text) is split
at its outline, Part entries replaced by their children; any other PDF reads exactly as at
version 5. The typography tier (`readTypographyLines`, `detectTypoHeadings`) was built and wired,
then unwired by owner ruling 2026-12-20: the Calibre sweep put 23 of 81 books further from their
EPUB's chapter count, and no `sizeRatio` / `runningPages` setting reached zero. The detector and its
pure tests stay for #6088, which also takes #6063's titled numbered headings. Sweep, trial table
and thresholds: `docs/testing/6074-pdf-structural-chapters.md`. Outline-only sweep: 81 books
compared, 0 worse, 2 closer (measured at `ae5d2609`).

SHA: (left for the verify child)
