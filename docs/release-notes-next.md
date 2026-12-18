<!--
Release notes for the NEXT version (technical register — this IS the GitHub
release body). bump-version.mjs feeds this file verbatim as the annotated-tag
message → release.yml, and uses it by DEFAULT (no --notes-file needed).
Everything in this HTML comment is invisible in the rendered release, so it
never leaks into the body.

TWO-FILE SHAPE (v1.15.0 onward when a cycle outgrows the limit): GitHub rejects
a release body over 125,000 characters, so a large cycle keeps the complete
technical changelog in docs/release-notes/vX.Y.Z-full.md (linked from the foot
of this file by an absolute URL pinned to the tag) and this file carries the
condensed body: keep it well under ~60,000 characters. A cycle that fits simply
keeps its full text here and needs no archive. Bug fixes belong in the notes
only if the bug could have affected the previously published version; a fix to
something introduced this cycle is folded into that feature's description.

Keep it current for each release:
  1. Update the version marker below.
  2. Rewrite the body (theme paragraph → ## ✨ Headline features with
     ### … (new) subsections → emoji-themed sections → bold-lead bullets with
     (#PR) refs → **Full changelog:** vPREV...vNEW footer). v1.7.0 is the
     canonical example; see CONTRIBUTING.md "Release notes".

The marker is what bump-version checks: if it doesn't match the version being
cut, the bump refuses (so a stale file can't ship as the body). The
user-facing, brand-voice notes live separately in RELEASE_NOTES.md (#/release-notes).

release-notes-next-version: 1.18.0

Cycle opened 2026-12-16 (v1.17.0 shipped; first PR of the new cycle reopens
this file per CONTRIBUTING.md "Release notes"). Populated PR-by-PR as the
v1.18.0 cycle progresses — do not reconstruct from git history at cut time.
-->

## ✨ Headline features

- **A new book's cover is settled before analysis starts (#4013).** The details screen shows a cover tile: the EPUB's embedded cover, else the first online match (OpenLibrary, Apple Books, Google Books), else a cover the server designs from the title, author and series. Change opens the picker, including a Designed cover tile and upload. Confirm writes the chosen cover, and it shows on the Analysing screen. Removing a fetched cover now gives the designed one, and a designed cover re-renders when the book's details change. Cover URLs are versioned, so a changed cover reaches the browser at once and now also reaches the Android companion. The server downloads the Chinese and Japanese cover fonts (about 36 MB) in the background on start; `COVER_FONTS_DIR` overrides where they go.

## 🛠️ Fixes

- **Some PDFs whose chapters open with a bare numeral now split into chapters (#6046).** A PDF whose chapters open with a styled number on its own line (`7`, `7.`) reached `parseText` with no heading it recognises, so the book parsed to one or two long chapters. From extractor version 5, `normalizePdfText` (pdf.ts, PDF only) rewrites a chain of such lines to `Chapter N` before chapter detection. A candidate is a lone numeral after a blank line, followed by a line of at least 3 characters. Each numeral continues the nearest earlier numeral one lower that nothing has continued yet and that has at least 200 characters of text between them, so the numbered sections or list items inside a chapter chain to the one before them and stay in their own chain; an opener with sections after it continues the chain of openers instead. A chain is rewritten when it starts at 1, has at least three members, its median spacing is at least 2,000 characters and, from eight members, its spacing is not near-constant. Chains are tried longest first, and one that overlaps an accepted chain, or starts within a typical chapter past its last opener, is dropped. When page boundaries are known (`parsePdf` passes them), a chain whose members open at least 60% of the text-bearing pages it spans is a running page number and is left alone; pages with fewer than 200 non-space characters do not count, and chapters of two or more pages are rewritten. A text that already has three `Chapter N` headings is left alone. Books where the numerals sit among page numbers, start above 1 or have no blank line before them are not changed. `MANUSCRIPT_EXTRACTOR_VERSION` moves 4 -> 5; books pinned to 1-4 keep their text. TXT, Markdown and EPUB output is unchanged. Measurements and the library sweep: `docs/testing/6046-pdf-chapter-detection.md`.
- **The export modal's Cancel no longer shares a slot with Submit (#5971).** The footer rendered one primary-slot button that changed role in place (Cancel while a job was queued or in progress, otherwise Submit), so a click aimed at Cancel could land on a Submit that replaced it as the job finished and start a new export. Owner decision 2026-12-16: separate the buttons. While a job is queued or in progress the primary slot keeps `export-submit`, disabled and labelled "Exporting…", and `export-cancel` (same rose styling) is its own element beside it. Distinct nodes were not enough: unmounting Cancel reflowed the right-aligned group and the primary's wider idle label grew over Cancel's old box. Cancel's slot is reserved from the first render (owner decision on #5971: a blank gap left of the primary before the first export is accepted): the button is always mounted, `invisible`, `disabled` and `aria-hidden` outside a running job, so its box is not hit-testable, and the primary and Retry have a fixed width (`w-48`, `w-[7.75rem]` below `sm`) so a label change never moves them. Labels wrap inside that width, so the button's height can still change between "Exporting…" and a long idle label; positions along the row do not. The modal is capped to `100dvh - 3rem` with a scrolling body, fixed header and footer, and the active-job row pinned between them (outside the scroller, so progress is never below the fold), so a short phone (iPhone 13, Moto G4) can always reach the footer's buttons; this also cures the Captions format's unreachable Submit on short phones that `main` already had. Below `sm` the footer stacks the note above the button row so the fixed group fits down to 360 px with no clipping (360 is the practical floor; the 44 px group cannot fit 320), and Close, Cancel and the primary take the 44 px touch target. Found in passing: the Format pill row and the Download tab's LAN-link/QR grid were wider than a phone and panned the body sideways, so both now wrap (the Captions pill was clipped at 360 px on `main`) (`min-h-[44px] fine-pointer:min-h-0`). Retry keeps the primary slot. Pinned by the "keeps Cancel and Submit as distinct elements while a job runs (#5971)" case in `src/modals/export-audiobook.test.tsx` and by `e2e/exports-cancel-position.spec.ts`, which for the generic download, Voice, Audiobookshelf and Smart AudioBook entries (plus Captions) at 375x812, 412x915, 1280x900 and coarse-pointer 360x640 and 390x664 samples `elementFromPoint` across the idle Submit's box after the start (never Cancel or Close) and across Cancel's box after the job settles (never Submit, Retry or Close), and asserts, when idle, running and settled, that the footer neither overflows nor clips, that the leftmost visible footer button stays inside the footer's content box, that no label is wider than its button, that the body does not pan sideways, that every visible footer button is on screen, and (running and settled) that the job row is on screen and unclipped.
