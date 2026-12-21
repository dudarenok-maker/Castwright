---
status: active
issue: 6088
depends-on: 303
---

# 304 — PDF typography tier: chapter-level headings (#6088)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Switch on #6074's PDF typography heading tier with a rule that picks chapter-level headings only, so that no library book reads further from its true chapter count than the extractor version it replaces.

**Architecture:** Three filters are added to the pure detector in `server/src/parsers/pdf-structure.ts`:
- keep candidate heading lines near the top of their page;
- choose one heading style as the chapter level;
- gate the result on plausibility.

`parsePdf` then wires that tier in at a new extractor version, through the same post-detection steps #6074 used, and keeps the non-typography result whenever the typography count is within 2 of it, or is not greater than it (amendment 2026-12-21).

**Tech Stack:** TypeScript, Vitest, pdfjs-dist (as pinned by #6074).

**Spec:** this document. The design is short, so it is folded in below.

**Reference implementation:** [`docs/testing/6088-reference/`](../testing/6088-reference/) holds exactly what was measured. It contains numbers and code only, no book data.
- `spike-hook.patch` is the change to `pdf-structure.ts` and `pdf.ts` at commit `abb66718`.
- `spike-runner.mts.txt` holds the rule as measured (variant **A0**).
- `results-by-book.csv` gives per-book counts, keyed by the sweep's anonymised book number.

**When this document and the reference disagree, the reference is what was measured.** Stop and report the disagreement rather than choosing.

**Depends on:** plan [303](303-pdf-structural-chapters.md) (#6074) merged. #6074 ships the outline tier at extractor version 6. It leaves the typography tier in the code, unit-tested but not wired in: commit `7caed665` removed the wiring, deleted `pdf-typography-tier.test.ts`, and marked the two typography fixtures in `pdf-real.test.ts` `it.fails` with a `// #6088` comment. Read #6074's merged code before starting. Where it differs from what this plan says, #6074's code is the base.

## Design

### Why

#6074's library sweep (81 Calibre PDFs with an EPUB chapter count) found that the typography tier, as built, puts 23 books further from their EPUB count than v5. Some miss by hundreds of chapters.

The cause is that `detectTypoHeadings` treats every large or bold line as a heading. Chapter headings, section headings and bold run-in heads all become chapters. Raising `sizeRatio` only brought the count down to 20. The problem is telling heading levels apart, not the threshold.

### Approaches measured (owner rulings 2026-12-20 and 2026-12-21)

Two spikes ran each candidate rule through the real `parsePdf` pipeline on the 74 library books where the outline tier does not apply. Results are aggregates and book numbers only. The baseline is v5: 14 exact, 23 within ±1.

| rule | exact | ±1 | closer | worse |
|---|---|---|---|---|
| R0, as built | 7 | 15 | 23 | 23 |
| R2, page-top only | 14 | 20 | 25 | 9 |
| R1, heading level only | 11 | 20 | 18 | 9 |
| R3, page-top + level (+ gate, which never fires after page-top) | 13 | 22 | 13 | 4 |
| **R3G + band 2 (chosen)** | **14** | **23** | **12** | **0** |
| R2G + band 2 | 14 | 23 | 12 | 1 (41 → 75, true 42) |

**The owner chose R3G + band 2,** the only measured rule with zero books worse. R3 alone leaves 4 books worse by 1 or 2, which breaks the bar. R2G + band 2 makes one book much worse.

**Spike 2 compared three choices for what the numbered chain looks past** (S, A and A0). All three give identical counts on all 74 books. Only **A0** gets #6074's "contents list with blurbs" shape right, so A0 is the rule. In A0, the chain's next-heading gap and its back-matter cutoff see every candidate heading, before the page-top filter.

### The rule, exactly as measured (variant A0)

1. **Candidates.** These are unchanged from #6074's `detectTypoHeadings`, except for the single-letter exclusion below (amendment 2026-12-21).
   - **Shape.** The line is at most `maxHeadingChars` long and starts with a letter or digit.
   - **Not a drop cap (amended 2026-12-21, owner-approved).** The trimmed line is not one letter (`/^\p{L}$/u`). `\p{L}` also matches Han, kana and Hangul, so a one-character CJK heading is never a candidate either: kanji-numeral heads `一`..`十` drop out, and a book of one-kanji titles makes the tier decline. The "only ever add chapters" guard means such a book falls back to v6 and never reads worse. A decorative drop cap is a one-letter line far larger than the heading, so without this a drop-cap style would be chosen as the chapter level. The line is still counted when ranking its page's lines (below).
   - **Not a running head.** The line is not a running head or foot (`runningHeadKeys`).
   - **Style.** Either the line is at least `sizeRatio` × the body size (`weightedMedianSize`), or all of these hold:
     - it is bold;
     - it is at least body size;
     - the next line on its page is not bold;
     - it does not end in sentence punctuation.
   - **Recorded for each candidate:** its flat line index, page index, text, number (`NUMBERED_RE`), size, bold, and its **rank**. The rank is its position among its page's lines, not counting running heads and feet.
2. **Page-top.** Keep the candidates whose rank is less than `pageTopLines` (3).
3. **Chapter level.** Group the page-top candidates by style key: `(round(size × 2) / 2, bold)`.
   - **Order.** Order the styles by size, largest first, with bold before regular on ties.
   - **Gap.** The gap between two consecutive lines of a style is the character count of every line strictly between them. The median of a list is `sorted[floor(n / 2)]`.
   - **Pick.** Take the **first** style with at least 2 lines and a median gap of at least `levelMinGap` (3,000). Then run #6074's selection on that style's lines:
     - if 2 or more of them have no number, take those;
     - otherwise take `firstQualifyingChain(numberedOfThisStyle, ALL candidates from step 1, lines, opts)`, or the unnumbered lines if that chain has fewer than 2.

     This is variant A0: the chain's `all` argument is every candidate, before the page-top filter.
   - **No fall-through.** If the selection returns fewer than 2, the tier declines. It does **not** try the next style. If no style qualifies, the tier declines too.
4. **Gate.** Accept the chosen headings only if `2 ≤ count ≤ pages / 2` and their median gap is at least `levelMinGap`. Otherwise the tier declines.
5. **After detection** (in `parsePdf`). Use exactly #6074's typography block at `abb66718` (`pdf.ts` ~599-613; see the reference patch), in this order:
   1. drop headings matching `BARE_NUMERAL_RE`;
   2. `selectOutlineChapters`;
   3. `locateOutlineChapters`, accepted at `OUTLINE_TRUST_RATIO`;
   4. `rewriteLocatedHeadings`;
   5. skip `normalizePdfText`;
   6. `parseText`.
6. **Band.** Compare the final chapter count of the typography result with the result this version gets without typography. That result is the outline tier declining, then the v5 bare-numeral path. If the two counts differ by `bandChapters` (2) or less, use the non-typography result **entirely**, including its text and titles. If the typography read throws, the tier declines. **Amended 2026-12-21 (owner-approved):** the typography result is also used only when its final chapter count is **strictly greater** than the non-typography result's; otherwise the non-typography result is used entirely, text and titles included, the same fallback the band uses. Both conditions must allow the typography result (the tier only ever adds chapters).

### Goals, non-goals, anti-goals

- **Goal:** zero library books further from their EPUB count than v6, and some closer. The spike measured 12 closer.
- **Non-goal: #6063.** Titled `N. Title` headings are not fixed: #60, #61 and #63 stay equal to v5, and #6063 stays open.
- **Non-goal: partial gains.** Some books get closer without reaching the true count; for example, one book reaches 27 of 105 chapters.
- **Anti-goal:** any book worse than v6, however small the margin.

### Known limits (owner-accepted 2026-12-20 / 2026-12-21)

1. **Tuned on this library.** The band equals the largest margin among R3G's worse books, and the bar re-sweeps the same library. The band also gives up small real gains: #60 went 12 → 13 against a true 17, and keeps 12.
2. **Title page as chapter 1.** A title line set in the chapter style at the top of page 0 becomes chapter 1. If the title is numbered (`1. …`), it also takes chapter 1's slot, and the real chapter 1 merges into it.
3. **Part over chapters.** When `Part` headings are the largest qualifying style, the rule picks the Parts and the book splits into Parts only. The band keeps v6 when the result is within 2 of it.
4. **Shared styles.** When chapter and section headings share one style, page-top is the only separation, and it is incomplete.
5. **Count, not boundaries.** The bar counts chapters. On the 12 books the rule changes:
   - 7 open on a short front-matter chapter (v5: 5 by body length alone);
   - 24 chapters are under 500 characters (v5: 21).
6. **Import cost.** Every non-outline PDF pays a per-page font read at the new version. Task 4 measures it.
7. **Floated drop caps leave the letter displaced (added 2026-12-21, #6102).** The rule never reads a drop cap as a heading, but a floated drop cap (CSS `::first-letter { float: left }`) is painted before its chapter's heading, so the text layer reads `T`, `The Lantern Road`, `hat morning...`. Each chapter then splits at its real title, and the letter is not put back: a chapter's body starts mid-word, the letter trails the previous chapter, and the text before the first heading is a front chapter of one character (`Chapter 1`). Re-joining the letter is follow-up #6102 and is not done here. CSS `initial-letter` drop caps extract in reading order and are unaffected.

### Amendment 2026-12-21 (owner-approved, second): only ever add chapters

The re-sweep of amendment 1 put book #56 at 17 chapters against 198 (version 6 read 52): with the drop cap excluded the book took the typography path, which lost chapters. Owner ruling, option 2, amending step 6 above: the typography result is used only when its final chapter count is strictly greater than the non-typography result's, checked after the band (both must allow it); otherwise the non-typography result is used entirely, text and titles included. Re-sweep: 0 worse, the same 11 closer and 70 unchanged, #56 back at 52 (figures in `docs/testing/6088-pdf-typography-chapter-level.md`). Pinned by `keeps the non-typography result when typography finds fewer chapters, even outside the band` (`pdf-typography-tier.test.ts`); mutated (condition removed), it goes red.

### Amendment 2026-12-21 (owner-approved): single-letter lines are never candidates

PR review pass 1 found that a chapter-opening drop cap (a one-character line, larger than the heading, rank 1 under it) was the first style `ordered.find` accepted, so chapters were titled `T`, `W`, `N`... and letters read as roman numerals (I, M, L...) were filtered by `BARE_NUMERAL_RE`, merging chapters. Owner ruling, option (a): a line of a single letter is never a heading candidate, so a drop-cap style can never be the chapter level. Owner ruling 2: rule only, record the displaced letter as known limit 7; the re-join is #6102. This amends the binding A0 candidate text; every other step is as measured. Pinned by `detectTypoHeadings: a one-letter line is never a heading` (`pdf-structure.test.ts`) and the two drop-cap fixtures in `pdf-real.test.ts`.

## Global Constraints

- **Gating.** All behaviour is gated on a new `MANUSCRIPT_EXTRACTOR_VERSION`, #6074's value + 1 (expected 7). Add the `server/src/parsers/version.ts` comment entry in the existing style. A PDF pinned to the previous version re-reads byte-identically; the PDF pin tests live in `server/src/parsers/pdf-real.test.ts`, not in `book-state.extractor-pin.test.ts`, which is EPUB-only. Update any version number that test's header names.
- **Copyright.** The Calibre library and `C:\Claude\castwright-corpus` are read-only and copyrighted.
  - Never copy book text, titles, authors or file names into the repo, a commit, a PR or a GitHub comment.
  - Report aggregates and anonymised book numbers only.
  - Test fixtures are synthetic or generated.
- **Bar.** The library sweep shows zero books further from their EPUB count than the previous version.
- **New `TYPO_DEFAULTS` keys:** `pageTopLines: 3`, `levelMinGap: 3000`, `bandChapters: 2`. The 0.5 pt rounding is fixed, not an option.
- **Measured semantics are binding.** Rank, style order, gap and median definitions, the A0 chain argument, no fall-through, and the post-detection steps are exactly as written in [The rule](#the-rule-exactly-as-measured-variant-a0). Do not "improve" them.

## Review Focus

1. **One page.** Every line on one page: the **gate** declines (`pages / 2 < 2`). Pin that.
2. **Contents list with blurbs** (#6074's shape, scaled so the level rule applies). A0 must take the real chapter 1, not the contents entry. Pin it. This is the one case where A0 differs from the other choices.
3. **Title page and Part.** Pin known limits 2 and 3 as characterisation tests whose names say "known limit (#6088)", so a later fix shows up as a deliberate test change.
4. **Band edges.** At a difference of exactly 2, the non-typography text and titles are kept; at 3, typography is used. Pin both.
5. **Structure read throws.** With the read mocked to throw, the import still completes on the non-typography path. A truly invalid file fails at `getText` before this tier runs (book #27 does), so it is not testable here.

---

### Task 1: Chapter-level rule in the pure detector

**Files:**
- Modify: `server/src/parsers/pdf-structure.ts` (`TypoOptions`, `TYPO_DEFAULTS`, `detectTypoHeadings` and its candidate collection)
- Test: `server/src/parsers/pdf-structure.test.ts`

**Interfaces:**
- Consumes: #6074's `TypoLine`, `detectTypoHeadings`, `firstQualifyingChain`, `runningHeadKeys`, `weightedMedianSize`.
- Produces: `detectTypoHeadings(pages: TypoLine[][], opts?: TypoOptions): Array<{ pageIndex: number; text: string }>`, with the same signature and new behaviour, and `TypoOptions` with the three new keys.

- [ ] **Step 1: Write failing tests** on synthetic `TypoLine[][]` pages with an 11 pt body:
  - `keeps only page-top candidates`: a bold body-size run-in head at line 10 of each page is not chosen.
  - `chooses one style as the chapter level`: 12 lines at 18 pt on page tops with about 8,000 characters between them, plus 40 bold 14 pt lines, also on page tops, about 1,500 apart. Expect exactly the 12.
  - `skips a style whose gaps are short after the page-top filter`: a 20 pt line at the top of every page, with pages of about 2,000 characters, plus 18 pt chapter lines at the tops of every fourth page. Expect the 18 pt lines.
  - `contents list with blurbs takes the real chapter 1` (Review Focus 2).
  - `one page declines` (Review Focus 1).
  - `known limit (#6088): a title in the chapter style becomes chapter 1`, and `known limit (#6088): Part headings over chapters are chosen` (Review Focus 3).
  - `a qualifying style whose selection is empty declines without falling through`.
- [ ] **Step 2: Bring #6074's existing typography cases in this file up to date.** Many use 1-2 pages and short chapters, which the gate now declines. Rewrite each one onto enough pages and text to keep its original intent. Never delete one. List every rewritten case in the commit body.
- [ ] **Step 3: Run** `npm --prefix server exec -- vitest run src/parsers/pdf-structure`. The new cases should FAIL.
- [ ] **Step 4: Implement** [The rule](#the-rule-exactly-as-measured-variant-a0) steps 1-4, matching `docs/testing/6088-reference/spike-runner.mts.txt` (`analyse`, `r1`, `pageTop`, `gate`, with A0's chain argument).
- [ ] **Step 5: Run the file.** Everything should pass.
- [ ] **Step 6: Mutate each filter.** Turn off page-top, the level rule and the gate one at a time, and switch A0's chain argument to the style's own lines. Paste the red output each mutation produces.
- [ ] **Step 7: Commit** `feat(server): pick chapter-level PDF typography headings (#6088)`.

### Task 2: A multi-page typography fixture

**Files:**
- Modify: `docs/testing/6074-make-structure-fixtures.mjs` (#6074's generator; follow its shape)
- Create: `server/src/parsers/__fixtures__/structure-typography-chapters.pdf`, plus its line in that folder's `README.md`

#6074's two typography fixtures run 3 pages with about 1,600-character chapters, so the gate always declines them.

- [ ] **Step 1: Generate** a Castwright-owned fixture with no outline:
  - **Chapters:** at least 12 pages, with 8 chapters at 18 pt, each at the top of a new page with at least 3,500 characters of body;
  - **Sections:** a bold 14 pt section heading inside each chapter, below the page top;
  - **Text:** invented text only.
- [ ] **Step 2: Check** that the generator is deterministic. Run it twice and compare the bytes, or document why they differ.
- [ ] **Step 3: Commit** `test(server): generate a multi-page PDF typography fixture (#6088)`.

### Task 3: Wire the tier into `parsePdf` with the band, at a new version

**Files:**
- Modify: `server/src/parsers/pdf.ts` (`parsePdf`), `server/src/parsers/version.ts`
- Test: `server/src/parsers/pdf-real.test.ts`, and a mocked-structure test file for the band edges (Review Focus 4-5). A mocked harness must supply multi-page `getText` and typography, otherwise locate and the gate decline everything.

**Interfaces:**
- Consumes: Task 1's `detectTypoHeadings`, Task 2's fixture, and #6074's `readPdfStructure`, `selectOutlineChapters`, `locateOutlineChapters`, `rewriteLocatedHeadings`, `normalizePdfText`, `parseText`.
- Produces: `parsePdf` behaviour at the new version, and `MANUSCRIPT_EXTRACTOR_VERSION` + 1.

- [ ] **Step 1: Write failing tests.**
  - Task 2's fixture yields 8 chapters at the new version.
  - Band edges: at exactly 2 the non-typography text and titles are kept; at exactly 3 typography is used.
  - A mocked structure-read throw still imports.
  - A PDF pinned to the previous version is byte-identical.
  - Bare-numeral headings keep their titles at the new version, and a plain PDF reads the same at the new version as at the previous one. #6082 deleted these pins; restore them.
- [ ] **Step 2: Run** the tests. They should FAIL.
- [ ] **Step 3: Implement** [The rule](#the-rule-exactly-as-measured-variant-a0) steps 5-6. Bump the version and add its comment entry.
- [ ] **Step 4: Resolve the `// #6088` `it.fails` markers** on #6074's two fixtures in `pdf-real.test.ts`.
  - If a fixture now passes, make it a normal `it`.
  - If not, keep it as `it.fails` with a durable reason (fixture too short for the gate) instead of an issue number that will close.
- [ ] **Step 5: Run** `npm --prefix server exec -- vitest run src/parsers src/routes/book-state.extractor-pin`. It should pass.
- [ ] **Step 6: Mutate.** Remove the band, then remove the version gate, and paste both red outputs.
- [ ] **Step 7: Commit** `feat(server): wire chapter-level PDF typography at a new extractor version (#6088)`.

### Task 4: Library sweep, reference diff, write-up and release notes

**Files:**
- Modify: `docs/testing/6046-library-sweep.mjs`. Its `structurePath` / `typoHeld` logic still says typography is held back (#6088). Update it so the path labels are right at the new version, and fix its comments.
- Create: `docs/testing/6088-pdf-typography-chapter-level.md`
- Modify: `docs/release-notes-next.md`, `RELEASE_NOTES.md`, this plan's `status:` and its `docs/features/INDEX.md` row

- [ ] **Step 1: Sweep** at the previous version into `C:\Claude\castwright-corpus\6088-calibre-sweep\before` and at the new version into `...\after`. Record each book's parse time.
- [ ] **Step 2: Compare against the reference.** For every book in `docs/testing/6088-reference/results-by-book.csv`, compare the new version's count with the reference after band 2. The reference applies the band to its `A0` column against `v5`.
  - Report every mismatch as `#N reference -> built`.
  - #6074's review fixes after the spike (`562172ac`, `10009a21`, both in outline locating, which the typography branch reuses) may legitimately move counts. Report any that do, rather than hiding them.
- [ ] **Step 3: Check the bar.** No book may be further from its EPUB count than the previous version. If any is, do not tune anything: post `AGENT BLOCKED` with the aggregates, the book numbers and the reference diff. A threshold change is the owner's call.
- [ ] **Step 4: Write up** in `docs/testing/6088-pdf-typography-chapter-level.md`:
  - exact, ±1, closer, same and worse;
  - the closer books, as `#N before -> after (EPUB)`;
  - the reference diff;
  - parse-time medians and the worst ratio before and after (flag any book over 2× in the receipt);
  - the six known limits;
  - book numbers only.
- [ ] **Step 5: Add release notes:** a technical entry in `docs/release-notes-next.md` and a user-facing line in the in-progress section of `RELEASE_NOTES.md`, matching the tone of #6074's line.
- [ ] **Step 6: Commit** `docs(docs): record the PDF typography chapter-level sweep (#6088)`.

### Verify and ship

- **Verify child.** A `[verify]` child:
  - re-runs the parser suite;
  - re-runs any Task 1 or Task 3 mutation whose receipt shows no output;
  - re-reads the sweep CSVs and the reference diff to confirm zero books worse;
  - opens the PR with `Closes #6088` and `Refs #6063 #6074`.
- **Supervise child.** A `[supervise]` child takes the PR through review and merge.
- **No on-box row** is owed: the sweep runs on this box, and no GPU, sidecar or analyzer is involved.

## Ship notes

Status stays `active` until the verify child's PR merges; the SHA is left for it.

Version 7 ships the chapter-level typography tier. Library sweep (81 PDFs compared with their EPUB): 0 books further from their EPUB than version 6, 11 closer, 70 unchanged. One mismatch with the spike's reference (#38, reference 11, built 4: the locator finds 0.75 of its 12 headings, under the 0.8 trust ratio). Parse time for a PDF with no outline is about 2.3x the median. Write-up: [`docs/testing/6088-pdf-typography-chapter-level.md`](../testing/6088-pdf-typography-chapter-level.md).
