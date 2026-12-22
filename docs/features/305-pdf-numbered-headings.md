---
status: draft
issue: 6118
depends-on: 304
---

# 305 - PDF import: numbered bookmarks, wrapped headings and mid-page headings (#6118)

**Goal:** the two PDFs reported on #6063 split at their real chapters, and no library book reads further from its EPUB chapter count than at extractor version 7.

**Architecture:** three additions behind extractor version 8. Two are in the outline locator, one is a second typography rule that runs after the existing one. Versions 1-7 re-read byte-identically.

**Reference:** [`docs/testing/6063-reference/`](../testing/6063-reference/) is the code that was measured. Code and numbers only, no book data.
- `rules.patch`: the whole `pdf-structure.ts` change (rules A, B and C). `git apply` it from the repo root.
- `pipeline.mts.txt`: the version 7 and 8 orders, runnable on any PDF (usage in its header).
- `results-by-book.csv`: chapter counts per library book, including each `sizeRatio` tried.
- `retitle.mjs`: rewrites a PDF's bookmark titles, for the fixture.

The reference is the measured behaviour. If this plan and the reference disagree, stop and report it.

## Why

The files are called PDF-1 and PDF-2 and are described by shape only; they are someone's books. Each has 25 true sections: an unnumbered intro, then 24 headed `N. Title`. Version 7 reads 3 and 2.

- **PDF-2** has 25 bookmarks. The first is `1. <Intro>` and the rest are `N+1. N. Title`, one number more than the printed heading, so none match. One heading also wraps onto two lines.
- **PDF-1** has one bookmark. Its headings are bold at 1.4x body size, but mid-page, and the version 7 rule only reads the first 3 lines of a page.
- **Wrapped headings are not special to the reporter.** Any bookmark on a two-line heading is unmatched today, and its chapter merges into the one before.

## The rule (extractor version 8)

1. **Outline as is**, with rule B in the locator. If it is trusted, use it and stop.
2. **Base** = the version 7 result, with rule B in the locator: numeral or plain text, or page-top typography under its existing guards.
3. **Outline with one number stripped (rule A)** replaces the base only when it gives more than `bandChapters` (2) more chapters.
4. Otherwise **headings anywhere on the page (rule C)** replace the base only when they give more than `bandChapters` more chapters.

Fonts are read whenever the outline as is is not trusted, as today. `outlineApplies` must use rule B at version 8, and must not consider a stripped outline.

**Rule A.** Remove one match of `/^\d{1,3}[.)]\s+(?=\S)/` from every outline title, recursively, then run `selectOutlineChapters` and `locateOutlineChapters` as usual: at least 2 entries, ratio at least `OUTLINE_TRUST_RATIO`. The stripped title is the chapter's title.

**Rule B.** For one entry, after the exact single-line pass finds nothing and before the prefix pass: a line and the line directly after it, whose folds joined equal the folded title. The match covers both lines.
- `LocatedChapter` gains `wrapped?: boolean`. A wrapped match is never a "kept" chapter label, in `rewriteLocatedHeadings` or `restoreOutlineTitles`.
- Contents-list detection counts a title printed on two lines as one row.
- Chromium glues the two lines in its bookmark (`Long QuietReckoning`). Put one space at the join when a letter or digit sits on both sides, unless the first line ends in a hyphen or either side is Han, Hiragana or Katakana. `fitsHeading` checks the spaced title.
- The locator takes `joinWrapped`, off by default; only version 8 turns it on.

**Rule C.** A new pure function beside `detectTypoHeadings`, which does not change.
1. Candidates, anywhere on the page: at least `sizeRatio` (1.2) x body size, at most `maxHeadingChars`, matches `HEADING_START_RE`, not a running head, not a single letter.
2. Two adjacent candidate lines of one style on one page are one heading, unless the second opens with its own number or the join passes `maxHeadingChars`.
3. Group by bold and by size rounded to 0.5 pt. The chapter level is the largest **bold** size with at least 2 headings and a median gap of at least `levelMinGap` (3,000). Every heading of it counts, numbered or not.
4. Decline when there are more headings than pages / 2, or when a **larger non-bold** size also passes step 3: that size is then the chapter level and the bold lines are its sections.
5. Then the same steps as page-top typography: drop bare numerals, `selectOutlineChapters`, locate at the trust ratio, rewrite, parse, restore titles.

## Measured (2026-12-22)

Library: 83 readable PDFs, 81 with an EPUB count. The harness first reproduced version 7's count on 83 of 83.

| `sizeRatio` | exact | within 1 | closer | worse |
|---|---|---|---|---|
| 1.1 | 13 | 20 | 4 | 3 (#53, #62, #63) |
| **1.2** | **14** | **23** | **3** (#19 27 -> 100 of 105, #38 4 -> 11 of 18, #57 6 -> 9 of 22) | **0** |
| 1.3 | 14 | 23 | 2 (#38, #57) | 0 |
| 1.4 | 14 | 23 | 1 (#57) | 0 |

- **Rule A touches no library book**, since none has numbered bookmarks. Its evidence is PDF-2 and generated files.
- **Rejected:** any bold or large line anywhere (4 worse); no bold requirement (no gain, looser); a numbered `1, 2, 3...` chain only (up to 2 worse).
- **Generated bad cases.** A first version of these rules turned a correct 8 chapters into 25 (large plain chapter titles over bold sections) and a correct 14 into 2 (numbered Part bookmarks over titled chapters). The guards in steps 3 and 4 above keep both. The library could not have shown this.

Reporter's files, measured in a cloud sandbox with this reference. In both, the intro and all 24 numbered headings start their own chapter with a complete title.

| | version 7 | version 8 | step | extra chapters |
|---|---|---|---|---|
| PDF-1 | 3 | 27 | rule C | 2, both front pages |
| PDF-2 | 2 | 26 | rule A, one heading through rule B | 1, the front page |

## Known limits

1. **Front pages become chapters.** PDF-1's title line and its printed contents list each become a short chapter, 2 more than the true 25. PDF-2 keeps a short front chapter. The user can exclude them.
2. **A style shared with sections.** Bold section headings in the chapter style, far enough apart, become chapters. The gates and the more-than-2 rule are the only guards.
3. **Headings that are not bold**, or under 1.2x body size, are still missed mid-page.
4. **Three-line headings** are not joined, nor is a heading split by a blank line.
5. **Stripping can expose front matter.** `1. Introduction` or `12. Notes` becomes a title the front-matter filter knows, so that entry is dropped and its text joins its neighbour.
6. **A running head that repeats a wrapped title on one line** can win over the heading itself.
7. **A book that gains 2 chapters or fewer** keeps the version 7 result.
8. **Count, not boundaries.** The library bar counts chapters.

## Global constraints

- All behaviour is gated on `MANUSCRIPT_EXTRACTOR_VERSION` 8, with a `version.ts` entry. A PDF pinned to 7 re-reads byte-identically.
- The Calibre library is read-only and copyrighted: aggregates and `#NN` only, never a title, author, file name, path or excerpt. The same goes for PDF-1 and PDF-2. Fixtures use invented text.
- Bar: no library book further from its EPUB count than at version 7.
- Measured semantics are binding; do not tune them.

## Tasks (one commit each)

### Task 1: rules A and B in the outline locator

Files: `server/src/parsers/pdf-structure.ts`, `pdf-structure.test.ts`.

Produces `stripOutlineNumberPrefix(entries: OutlinePageEntry[]): OutlinePageEntry[]`, `locateOutlineChapters(chapters, text, pageStarts, opts?: { joinWrapped?: boolean })` and `LocatedChapter.wrapped`. Take every hunk of `rules.patch` except `detectAnywhereHeadings`.

Tests:
- `strips one leading number and leaves the heading's own`: `2. 1. The Lantern Road` -> `1. The Lantern Road`; `1. Introduction` -> `Introduction`; `The Night Ferry` and `1984` unchanged; children are stripped too.
- `joins a heading wrapped onto two lines`: located, `wrapped` is true, `lineEnd` is the second line's end, and the rewrite removes both lines.
- `does not join by default`.
- `an exact line still wins over a wrapped match`, and `a wrapped match wins over a prefix match`.
- `does not join across a blank line`.
- `does not take a contents row that wraps`: a printed contents list in which one row wraps, before the body.
- `a wrapped title comes back whole through restoreOutlineTitles`, with a plain title and with a `Chapter 7: ...` title.
- `puts a space at the join of a glued title`: `Long QuietReckoning` -> `Long Quiet Reckoning`. Unchanged: a title that already has the space, a first line ending in a hyphen, a Han or Kana join.

Mutations, each with its red output: strip two numbers; join on by default; order the join after the prefix pass; drop `wrapped` from the "kept" test; count a wrapped contents row as no row.

### Task 2: rule C as a pure detector

Files: `server/src/parsers/pdf-structure.ts`, `pdf-structure.test.ts`.

Produces `detectAnywhereHeadings(pages: TypoLine[][], opts?: TypoOptions): Array<{ pageIndex: number; text: string }>`, the last hunk of `rules.patch`.

Tests, on synthetic pages:
- `finds bold larger headings below the page top`, where `detectTypoHeadings` returns nothing.
- `keeps numbered and unnumbered headings of the style`.
- `ignores bold lines under 1.2x body` and `ignores large lines that are not bold`.
- `declines when a larger style that is not bold is the chapter level`.
- `skips a larger bold style whose lines sit close together`.
- `joins a heading that wraps`, and `does not join two numbered headings`.
- `ignores running heads and one-letter lines`.
- `declines above pages / 2 headings`.
- `known limit (#6118): a title line in the chapter style is a chapter`.

Mutations: drop bold; drop the size test; drop the pages / 2 gate; drop the larger-plain-style decline; drop the wrap join.

### Task 3: fixtures

Files: `docs/testing/6074-make-structure-fixtures.mjs`, `server/src/parsers/__fixtures__/`, its `README.md`.

- `structure-outline-prefixed.pdf`: printed headings `Before the Lamps`, then `1. Title` to `6. Title`, running on without page breaks, 18 pt on 11 pt body and **not bold**, so that rule C declines and only rule A can find them. Title 4 is long enough to wrap onto two lines (about 70 characters). Bookmarks are Chromium's own, retitled with ``(t) => `${++k}. ${t}` `` through `retitleOutline`. Expected at 8: 7 chapters. At 7: 1.
- `structure-typography-midpage.pdf`: no bookmarks. `Before the Lamps`, then exactly 8 `N. Title` headings, bold 20 pt on 14 pt body, about 5,500 characters a chapter and at least 24 pages, running on without page breaks. Expected at 8: 9 chapters. At 7: 1.
- `structure-outline-one-numbered.pdf`: 9 plain chapter titles and one `3. The Third Bell`, with matching bookmarks. Expected at 7 and at 8: 10, with that title whole.

`Before the Lamps` is deliberate: `Introduction` is a front-matter word and would be dropped once stripped. Copy `retitleOutline` into the generator; do not import it from the reference. Write only the new files; do not regenerate the existing PDFs. Confirm and paste, using `pipeline.mts.txt`: the counts above, and exactly one wrapped match in the first fixture.

### Task 4: wire it into `parsePdf` at version 8

Files: `server/src/parsers/pdf.ts`, `version.ts`, `pdf-real.test.ts`, `pdf-typography-tier.test.ts`, `html-utils.test.ts` (it pins the current version number).

Follow `run()` in `pipeline.mts.txt`. `parsePdf` keeps version 7's code path as it is and adds the version 8 steps behind the gate.

Tests:
- The three fixtures give the exact counts and titles in Task 3 at 8, the wrapped heading included.
- The three fixtures at 7 match a recorded version 7 result: count, titles and bodies.
- `a trusted outline is never stripped`: `structure-outline-one-numbered.pdf` keeps 10 chapters and `3. The Third Bell`. This is what catches "strip first".
- `a stripped outline needs more than 2 extra chapters` and `rule C needs more than 2 extra chapters`: a difference of 2 keeps the base, text and titles; 3 replaces it.
- `rule C never replaces a trusted outline`.
- The existing `a structure read that throws` test also runs at 8.

`pdf-typography-tier.test.ts` mocks `outline: null` and ignores the `needTypography` callback. For the outline cases, give its mock an outline variable, a builder for mid-page headings, and make it honour the callback. Do not weaken an existing test. Also correct the comments that name version 7 as current, in `pdf-real.test.ts` and `server/src/routes/book-state.extractor-pin.test.ts`.

Mutations: remove the version gate; remove each more-than-2 rule; strip before trying the outline as is.

### Task 5: sweep, write-up, release notes

Files: `docs/testing/6046-library-sweep.mjs`, `docs/testing/6063-pdf-numbered-headings.md` (new), both release-notes files, this plan's `status:`, `docs/features/INDEX.md`.

- Teach the sweep's `structurePath` the version 8 order. Let it split its books across processes (`SWEEP_SHARD=i/n`), each writing its own result files, with book numbers taken from the full list so they do not change with the split. One process takes many minutes.
- Sweep at 7 and at 8. Parse times must come from an unsharded run or be left out.
- Compare 7 with the `v7` column and 8 with `v8_expected` in `results-by-book.csv`. The sweep's own path labels need not match `v8_step`; compare counts. List every mismatch.
- Bar broken: post `AGENT BLOCKED` with aggregates; do not tune.
- Write-up: the table, the comparison, the known limits.
- Release notes: reopen both files for 1.19.0 if they still describe 1.18.0 (CONTRIBUTING.md, "Release notes"), then add an entry to each.

### Verify and ship

The verify child re-runs the suites, mutations and sweep, and opens the PR with `Closes #6118` and `Refs #6063 #6088 #6074`. A supervise child reviews and merges it. No on-box row is owed: no GPU, sidecar or analyzer is involved. **#6063 stays open** until the reporter's two files have been re-run on the merged code and the result is posted there.
