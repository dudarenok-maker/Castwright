---
status: draft
issue: 6063
depends-on: 304
---

# 305 - PDF import: numbered bookmarks, wrapped headings and mid-page headings (#6063)

**Goal:** the reporter's two PDFs split at their real chapters, and no library book reads further from its EPUB chapter count than at extractor version 7.

**Architecture:** three small additions behind extractor version 8. Two are in the outline locator, one is a second typography rule that runs after the existing one. Versions 1-7 re-read byte-identically.

**Reference:** [`docs/testing/6063-reference/`](../testing/6063-reference/) holds what was measured (code and numbers only, no book data): `wrapped-locator.patch`, `anywhere-rule.mts.txt`, `pipeline-v8.mts.txt`, `results-by-book.csv`, and `retitle.mjs` for the fixture. If this plan and the reference disagree, stop and report it.

## Why

The files are called PDF-1 and PDF-2 and are described by shape only; they are someone's books. Each has 25 true sections: an unnumbered intro, then 24 headed `N. Title`. Version 7 reads 3 and 2.

- **PDF-2** has 25 bookmarks. The first is `1. <Intro>` and the rest are `N+1. N. Title`, one number more than the printed heading, so none match. One heading also wraps onto two lines.
- **PDF-1** has one bookmark. Its headings are bold at 1.4x body size, but mid-page, and the version 7 rule only reads the first 3 lines of a page.
- **Wrapped headings are not special to the reporter.** Any bookmark on a two-line heading is unmatched today, and its chapter merges into the one before.

## The rule (extractor version 8)

`parsePdf` takes the first of these that applies:

1. **Outline as is** (version 6 behaviour), with rule B in the locator.
2. **Outline with one number stripped (rule A).** Only when step 1 is not trusted.
3. **The version 7 result**, with rule B in the locator: numeral or plain text, or page-top typography under its existing band and only-adds guards.
4. **Headings anywhere on the page (rule C)** replace step 3's result only when they give more than `bandChapters` (2) more chapters than step 3.

**Rule A.** Remove one match of `/^\d{1,3}[.)]\s+(?=\S)/` from every outline title, recursively, then run `selectOutlineChapters` and `locateOutlineChapters` as usual: at least 2 entries, ratio at least `OUTLINE_TRUST_RATIO`. A title without the prefix is unchanged. The stripped title is the chapter's title. `outlineApplies` (which decides whether fonts are read) must accept a stripped outline too.

**Rule B.** For one entry, after the exact single-line pass finds nothing and before the prefix pass: a line and the line directly after it, both non-empty when folded, whose folds joined equal the folded title. Contents rows and `fitsHeading` are checked as for an exact match. The match covers both lines, so the rewrite replaces both. It is never a "kept" chapter label. Chromium-made bookmarks glue the two lines (`Long QuietReckoning`), so when the title has a letter or digit on both sides of the join, put one space there; otherwise the title is unchanged. (The space is not in the reference patch; it does not affect matching.) The locator takes this as an option that defaults to off; only version 8 turns it on.

**Rule C.** A new pure function beside `detectTypoHeadings`, which does not change.
1. Candidates: length at most `maxHeadingChars`, matches `HEADING_START_RE`, not a running head, not a single letter, **bold and at least `sizeRatio` (1.2) x body size**. Any position on the page.
2. Group by size rounded to 0.5 pt. Largest first, take the first style with at least 2 lines and a median gap of at least `levelMinGap` (3,000). Take **every** line of it, numbered or not. Gap and median are defined as in plan 304.
3. Gate: 2 <= count <= pages / 2, and median gap at least `levelMinGap`; otherwise nothing.
4. Then the same steps as page-top typography: drop bare numerals, `selectOutlineChapters`, locate at the trust ratio, rewrite, parse, restore titles.

## Measured (2026-12-22)

Library: 83 readable PDFs, 81 with an EPUB count. The harness reproduced version 7's count on 83 of 83 first.

| | exact | within 1 | closer | worse |
|---|---|---|---|---|
| version 7 | 14 | 23 | | |
| **A + B + C** | 14 | 23 | **2** (#19 27 -> 100 of 105, #57 6 -> 9 of 22) | **0** |

- **Rule A touches no library book**, since none has numbered bookmarks. Its evidence is PDF-2 and the fixture.
- **Rule C thresholds:** at 1.2, 1.3 and 1.4x, and gaps from 1,000 to 4,000, no book is worse. #19's gain appears only at 1.2x. At 1.1x two books are worse.
- **Rejected:** any bold or large line anywhere (4 worse); dropping the bold requirement (no gain, looser); a numbered `1, 2, 3...` chain only (no gain, up to 2 worse).

Reporter's files, rules A and C without B: PDF-1 3 -> 27, all 25 true sections split correctly; PDF-2 2 -> 25, with chapter 23 (the wrapped heading) merged into 22. Rule B is expected to recover it (26 with the front chapter); that is **not yet measured on the real file** and is checked after merge.

## Known limits

1. **Front pages become chapters.** PDF-1's title line and its printed contents list each become a short chapter, 2 more than the true 25. PDF-2 keeps a short front chapter. The user can exclude them.
2. **A style shared with sections.** Bold section headings in the chapter style, far enough apart, become chapters. The gate and the more-than-2 rule are the only guards.
3. **Headings that are not bold**, or under 1.2x body size, are still missed mid-page.
4. **Three-line headings** are not joined, nor is a heading split by a blank line.
5. **Count, not boundaries.** The library bar counts chapters.

## Global constraints

- All behaviour is gated on `MANUSCRIPT_EXTRACTOR_VERSION` 8, with a `version.ts` entry. A PDF pinned to 7 re-reads byte-identically.
- The Calibre library is read-only and copyrighted: aggregates and `#NN` only, never a title, author, file name, path or excerpt. The same goes for PDF-1 and PDF-2. Fixtures use invented text.
- Bar: no library book further from its EPUB count than at version 7.
- Measured semantics are binding; do not tune them.

## Tasks (one commit each)

### Task 1: rules A and B in the outline locator

Files: `server/src/parsers/pdf-structure.ts`, `pdf-structure.test.ts`.

Produces `stripOutlineNumberPrefix(entries: OutlinePageEntry[]): OutlinePageEntry[]` and `locateOutlineChapters(chapters, text, pageStarts, opts?: { joinWrapped?: boolean })`.

Tests:
- `strips one leading number and leaves the heading's own`: `2. 1. The Lantern Road` -> `1. The Lantern Road`; `1. Introduction` -> `Introduction`; `The Night Ferry` and `1984` unchanged; children are stripped too.
- `joins a heading wrapped onto two lines`: located, `lineEnd` is the second line's end, and the rewrite removes both lines.
- `does not join by default`.
- `an exact line still wins over a wrapped match`, and `a wrapped match wins over a prefix match`.
- `does not join across a blank line` and `does not join a contents row`.
- `a wrapped title comes back whole through restoreOutlineTitles`.
- `puts a space at the join of a glued title`: `Long QuietReckoning` -> `Long Quiet Reckoning`; a title that already has the space, or a hyphen, there is unchanged.

Mutations, each with its red output: strip two numbers; join on by default; order the join after the prefix pass.

### Task 2: rule C as a pure detector

Files: `server/src/parsers/pdf-structure.ts`, `pdf-structure.test.ts`.

Produces `detectAnywhereHeadings(pages: TypoLine[][], opts?: TypoOptions): Array<{ pageIndex: number; text: string }>`. Share candidate and gap helpers with `detectTypoHeadings` only if its behaviour stays identical.

Tests, on synthetic pages:
- `finds bold larger headings below the page top`, where `detectTypoHeadings` returns nothing.
- `keeps numbered and unnumbered headings of the style`.
- `ignores large lines that are not bold` and `ignores bold lines under 1.2x body`.
- `skips a larger style whose lines sit close together`.
- `ignores running heads and one-letter lines`.
- `declines above pages / 2 headings` and `declines on one page`.
- `known limit (#6063): a title line in the chapter style is a chapter`.

Mutations: drop bold; drop the size test; drop the gate.

### Task 3: fixtures

Files: `docs/testing/6074-make-structure-fixtures.mjs`, `server/src/parsers/__fixtures__/`, its `README.md`.

- `structure-outline-prefixed.pdf`: bookmarks `1. Introduction` then `N+1. N. Title`, printed headings `1. Introduction` and `N. Title`, at least 6 numbered chapters running on without page breaks, one heading long enough to wrap onto two lines. Chromium builds bookmarks from heading text, and `aria-label` or hidden text does not change them, so retitle after printing with `retitleOutline` from the reference (a PDF incremental update, no new dependency).
- `structure-typography-midpage.pdf`: no outline, one unnumbered then at least 8 `N. Title` headings, bold 20 pt on 14 pt body, chapters of 4,000+ characters running on without page breaks, so most headings sit below a page's third line.

Write only the new files; do not regenerate the existing PDFs. Confirm and paste: version 7 reads neither fixture correctly, and exactly one heading wraps.

### Task 4: wire it into `parsePdf` at version 8

Files: `server/src/parsers/pdf.ts`, `version.ts`, `pdf-real.test.ts`, `pdf-typography-tier.test.ts`, `html-utils.test.ts` (it pins the current version number).

Tests:
- Both fixtures give their exact chapter count and titles at 8, the wrapped heading's chapter included.
- Both fixtures are byte-identical at 7 to a recorded version 7 result: chapter count, titles and bodies.
- `a trusted outline is never stripped`: headings and bookmarks that both read `N. Title` keep their numbers.
- `rule C needs more than 2 extra chapters`: a difference of 2 keeps the version 7 result, text and titles; 3 uses rule C.
- `rule C never replaces a trusted outline`.
- `a structure read that throws still imports`.

Existing tests that call the default or literal version 7 keep passing without weakening any. Mutations: remove the version gate; remove the more-than-2 rule; strip before trying the outline as is.

### Task 5: sweep, write-up, release notes

Files: `docs/testing/6046-library-sweep.mjs`, `docs/testing/6063-pdf-numbered-headings.md` (new), both release-notes files, this plan's `status:`, `docs/features/INDEX.md`.

- Teach the sweep's `structurePath` the version 8 order. Let it split its books across processes (`SWEEP_SHARD=i/n`), because one process takes many minutes.
- Sweep at 7 and at 8. Parse times must come from an unsharded run or be left out.
- Compare each book with `v8_expected` in `results-by-book.csv` and list every mismatch.
- Bar broken: post `AGENT BLOCKED` with aggregates; do not tune.
- Write-up: the table, the reference diff, the known limits.
- Release notes: reopen both files for 1.19.0 if they still describe 1.18.0 (CONTRIBUTING.md, "Release notes"), then add an entry to each.

### Verify and ship

The verify child re-runs the suites, mutations and sweep, and opens the PR with `Closes #6063` and `Refs #6088 #6074`. A supervise child reviews and merges it. No on-box row is owed: no GPU, sidecar or analyzer is involved. After merge, the reporter's two files are re-run in the cloud check, and the result goes on #6063; if either file is still wrong, #6063 is reopened.
