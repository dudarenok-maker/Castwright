Released 2026-12-22. [View on GitHub](https://github.com/dudarenok-maker/Castwright/releases/tag/v1.18.0).

---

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


**A PDF import and install repair release.** PDFs were the weakest way into Castwright: a PDF whose chapters don't start with a "Chapter N" heading usually came in as one or two very long chapters. v1.18.0 adds three ways of finding a PDF's chapters. It still misses some, and the write-ups list where. Around that: a new book's cover is chosen before analysis starts, Coqui XTTS installs that an upstream packaging change had broken work again, and Repair now actually repairs a Coqui XTTS, Kokoro or Qwen3-TTS install that won't load. The export window also gets three fixes, and muted text now meets WCAG AA contrast.

> ⚠️ **Upgrade note:**
>
> - **Books you've already imported keep their chapters.** To get the new PDF chapter detection on one, use Re-parse manuscript (it clears that book's cast and audio, as always) or import it again (#6046, #6074, #6088). - **A Coqui XTTS install that fails to load with `No module named 'six'`:** press Repair on the Coqui card. Before this release Repair answered "Already installed." and did nothing (#6044). - **Dev boxes:** Playwright 1.66.1 moves the bundled Chromium to revision 1260. Run `npx playwright install chromium` once before `npm run test:e2e`, the visual specs or `scripts/render-brand-pngs.mjs`, or Playwright fails with "Executable doesn't exist" (#6099).

---

## ✨ Headline features

### 📖 PDFs split into chapters more often — #6046, #6074, #6088

A PDF has no reliable chapter markup, so this is detection, not reading, and it is tuned on one library: 81 PDFs from the maintainer's own collection, each compared with the chapter count of the same book's EPUB. The bookmark and heading-style checks were each kept only because no book in that library ended up further from its EPUB's chapter count than before. A PDF goes through three checks in order:

- **The PDF's bookmarks (#6074).** If at least 80% of a PDF's outline entries can be found in its text, those entries become the chapters. Contents, notes and similar front and back matter are left out, and a Part with chapters under it is replaced by those chapters. In the library: 2 books closer to the EPUB's count (one only because its title page now becomes a chapter of its own), 79 unchanged.
- **Heading size and weight (#6088), for a PDF with no usable bookmarks.** Castwright looks at the first three lines of each page and picks the largest text style that comes back regularly, roughly a page or more apart, as the chapter heading. It replaces the previous result only when it finds more than two extra chapters. In the library: 11 books closer, 70 unchanged. **Importing a PDF with no bookmarks now takes about 2.3x as long** (median over 76 books, one machine); PDFs with bookmarks are unaffected.
- **Bare chapter numbers (#6046).** A chapter that opens with a number alone on its line (`7`, `7.`) now counts as a chapter heading, when the numbers run from 1 and the chapters are at least a page or so long. Running page numbers and short numbered lists are left alone.

**Known limits:** a title page in the same style as the chapter headings reads as chapter 1; Part headings can be chosen over chapters; a decorative drop cap can end up at the end of the previous chapter (re-joining it is #6102). The number check can read numbered notes or an appendix as the chapters when they are the book's only numbered run, and gets numbered sections inside chapters wrong in some layouts. Measured shapes and rates: [6046](https://github.com/dudarenok-maker/Castwright/blob/v1.18.0/docs/testing/6046-pdf-chapter-detection.md), [6074](https://github.com/dudarenok-maker/Castwright/blob/v1.18.0/docs/testing/6074-pdf-structural-chapters.md), [6088](https://github.com/dudarenok-maker/Castwright/blob/v1.18.0/docs/testing/6088-pdf-typography-chapter-level.md). Books are re-parsed only when you ask (see the upgrade note); TXT, Markdown and EPUB parsing is unchanged.

### 📖 A new book's cover is chosen before analysis starts (new) — #4013

The book details screen at import now has a cover tile. It uses the EPUB's own cover if there is one, otherwise the first match from OpenLibrary, Apple Books or Google Books, otherwise a cover the server designs from the title, author and series. The designed cover is a typeset title card, not artwork.

- **Change** opens the cover picker, which now includes the designed cover and an upload; Confirm saves your pick and it shows on the Analysing screen.
- **Removing a fetched cover** falls back to the designed one, and a designed cover is redrawn when you edit the book's details.
- **A changed cover now shows straight away**, in the browser and in the Android companion: cover URLs carry a version.
- **On first start the server downloads about 36 MB of Chinese and Japanese fonts** in the background, for designed covers in those scripts. `COVER_FONTS_DIR` sets where they go.

## ⚙️ Voice engine installs

- **New Coqui XTTS installs failed to load with `No module named 'six'` (#6044).** Coqui XTTS imports `six` without declaring it, and since python-dateutil 4.0 nothing else pulls it in. The installer now installs `six` itself and checks that it imports before downloading weights. Older venvs that already had it were unaffected.
- **Repair on a Coqui XTTS, Kokoro or Qwen3-TTS card did nothing when the engine was installed but would not load (#6044).** It checked only that the files were on disk and answered "Already installed." Repair now checks that the engine actually loads, re-runs the installer when it doesn't, and only marks it repaired once it loads. For Kokoro it also checks that `kokoro_onnx` imports and reports that error if it doesn't.
- **The Coqui XTTS install could fail at the end even though the weights would have downloaded fine on first use (#6045).** Its weights pre-fetch also loaded the whole model on the CPU, so a load problem was reported as a failed install. It now only downloads; if that download fails, the install still finishes with a warning and the weights download on first load. A failed weights download starts again from zero; there is no resume. `install-coqui.sh` and `install-coqui.ps1` now hand off to `install-coqui.mjs`, so all three behave the same.

## 📖 Import & manuscript

- **In Spanish, French and Russian books, a quoted word or phrase inside narration was treated as a line of dialogue (#6028).** A nickname, title or saying in quotation marks went to the analyzer as speech to attribute. Quotes inside a narration sentence with no speech verb next to them now stay narration; quotes with a speech verb ("dit-il", "dijo") are still dialogue. Other languages are unchanged. Calibration: `docs/testing/6028-embedded-quote-calibration.md`.

## 🎧 Export & listening

- **Retry and Remove on a job in the export window were always greyed out (#6068).** They work now. Remove appears only on a finished or failed job, here and in the Listen view's queue: it only hides the row, so on a running job it hid an export that kept going. To stop a running job, use Cancel in the export window that started it, while that window is still open.
- **On a phone or tablet the export queue row cut off its status, error and buttons (#6016).** The row now stacks those under the title when it is narrow, with 44 px touch targets.
- **Cancel and Submit in the export window shared one button, so a click aimed at Cancel could start a new export as the job finished (#5971).** They are now separate buttons that don't move, and the window fits short phone screens with its buttons in reach.

## ⚙️ Interface & accessibility

- **Muted text was below WCAG AA contrast (#5997).** Text that carries information is now at least 60% ink (4.5:1); icons, separators and disabled controls keep the lighter shade. Seventeen modals now announce themselves to screen readers as dialogs, by their title, and ten surfaces (modals, the revision views and the setup wizard) no longer repeat the page's header and footer landmarks. A guard test and an axe e2e keep this in place.

## 🏗️ Under the hood

- **Security patches:** `parse5` 8.1.1 (GHSA-wp8c-jm64-5g84, high: denial of service). It's a dev dependency, but every install includes dev dependencies, so v1.17.0 installs had it (#6106). Also `protobufjs` 7.6.6, `minimatch`, `@isaacs/nonrecursive-glob-match` 1.1.9 and `semver` 6.3.2 (#6086).
- **Dependency refreshes (#6099, #6100):** `react-router` 8.5.5, `@tanstack/react-virtual` 3.15.3, `@google/genai` 3.11.1, `openai` 7.77, `epub2` 4.0.0, `vite` 8.4.4 and dev tooling. Two packages are deliberately held back: `sax` stays on 1.x, because 2.x drops MOBI table-of-contents titles; `pdfjs-dist` stays at 5.4.296, because `pdf-parse` pins it and a second copy breaks the PDF outline reader. Both holds are in `.github/dependabot.yml`.

---

**Full changelog:** v1.17.0...v1.18.0
