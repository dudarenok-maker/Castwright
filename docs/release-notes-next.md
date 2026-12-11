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

release-notes-next-version: 1.17.0

Cycle opened 2026-12-11 (v1.16.0 shipped; first PR of the new cycle reopens
this file per CONTRIBUTING.md "Release notes"). Populated PR-by-PR as the
v1.17.0 cycle progresses — do not reconstruct from git history at cut time.
-->

## 🛠️ Fixes

- **A parse failure keeps its built-in error class through the parse worker.** The main-thread bridge (`parse-in-worker.ts`) rebuilt every non-`Unusable*` worker error as a plain `Error`, so a library-thrown `TypeError` / `RangeError` lost its class and its stack. It now rebuilds the built-ins by name from a closed list and restores the worker's stack, so the `[import] parse failed` and `[manuscripts] upload failed` logs show the parser's real stack. HTTP statuses and bodies are unchanged. Pinned by `parse-in-worker.error-class.test.ts` and a truncated-MOBI `RangeError` case in `parse-in-worker.parity.test.ts` (#5513, PR #5541).
- **Listening time from a phone east of UTC is no longer rejected (#5514).** `PUT /api/books/:bookId/listen-stats` accepts a `day.date` whose UTC midnight is up to 14 h ahead of the server (the largest timezone offset), instead of 5 minutes. Days are keyed by the device's local date, so the old limit answered `400 day.date is too far in the future` for part of every day.
- **The voice library no longer logs an ENOENT stack for the `_candidates` folder on every start (#5516, PR #5551).** Since v1.16.0 a clone sample creates `_candidates/` under the voice library, and `listEntries` read it as a voice entry, so the boot autolink pass warned about the missing `voice.json` on every start. `listEntries` now skips that exact name quietly (a constant shared with the writer in `clone-candidate.ts`); any other folder without a `voice.json` still warns.
- **EPUB/MOBI: the `[emphatic]` tag no longer splits a word or lands on punctuation.** `tagHtmlEmphasis` now rejoins a word the emphasis element opens inside (a drop-cap `<span>Q</span><em>UINCE…</em>` gives `[emphatic] QUINCE…`, not `Q[emphatic] UINCE…`; a word with apostrophes or digits such as `it’s` or `10th` rejoins whole), puts the tag after the leading punctuation and space when the element opens on punctuation after a word (`herself<em>, that is it</em>` gives `herself, [emphatic] that is it`), and emits no tag for a punctuation-only body after a word. Emphasis with no word glued in front (`<em>’Twas</em>`, `<em>…and then</em>`) is tagged as before, and a word never rejoins across a block boundary (#5563).
- **Quote pairing restarts at every paragraph.** `rewriteQuoteSpans` (the `[shouting]` / `[excited]` / `[hesitant]` dialogue detectors) treated `"` as opener and closer across the whole chapter, so one stray `"` inverted pairing for the rest of it and tags landed after a closing quote. The scan now stops at a paragraph break (a blank line); a single newline (a hard-wrapped line, a `<br>`) is a soft wrap and a quote still pairs across it (#5564).
- **All four fixes are extractor version 3, so existing books keep their text.** The third is the empty-spacer fix: since v2 every closing `</div>`, `</li>`, `</h1-6>` etc. is a paragraph break, so an EMPTY block between a decorative first letter and the rest of the word (`<span>T</span><div class="x"></div>he fat…`) split the word into a one-letter paragraph; at version 3 and up `stripHtml` deletes an empty or whitespace-only block before `tagHtmlEmphasis` and the closer replacement (so emphasis can still rejoin across the spacer) ONLY where it sits inside a word: a lone first letter of its run before it (a one-letter word such as `Part I` is not one), a letter (or an apostrophe, literal or an entity like `&#x2019;`, and a letter, `R’hllor`) after it, inline tags allowed in between, and never a self-closed tag. Known gap: a drop cap followed by a SPACE after the spacer (`A` + spacer + ` pale shadow`, Dance ch. 71 and 76) stays split, the same as before this fix. Any other empty block keeps its paragraph break, since it can be the only thing separating two inline runs (a Calibre table-of-contents `<li></li>`), and version 2 output is unchanged (#5512). The fourth is the uppercase hex reference: `&#X27;` decodes at version 3 and later and stays literal below it (#5572). `MANUSCRIPT_EXTRACTOR_VERSION` moves 2 → 3 and the version now reaches `tagHtmlEmphasis` (via `stripHtml`), `parseText` / `parsePdf` and the quote detectors in every format. A book stamped 1 or 2 (or unstamped) re-reads byte-identically on hydrate, title refresh and restructure, so saved sentences and restructure split points stay aligned; new imports and an explicit Re-parse manuscript or manuscript replace get version 3. Pinned by `parsers/extractor-version-3.parity.test.ts` and `store/manuscripts.extractor-pin.test.ts` (#5563, #5564, #5512, #5572; PR #5575).
- **Export jobs are keyed per book, so twin books both list their export (#5511, PR #5591).** After the duplicate-bookId repair two books can carry the same `export-manifests/exp_X.json` id; the in-memory `jobs` table keyed on the export id alone let one twin's row overwrite the other's, so one of them lost its export from the list and could not download it. Every `jobs` read and write now goes through `jobKey(bookId, exportId)`. A deleted book's rows are evicted too (`forgetBookExports`, called from `DELETE /:bookId` once the folder is removed), so a book re-created under the same slug id no longer lists the old book's exports. Still open (#5618): a book folder removed outside the app never reaches DELETE, so its rows stay listed on a re-imported book until a restart, and a book renamed by Library Edit and then deleted from its unreadable row keeps its rows and gate entry under the old id.
- **AAC/M4A: a longer chapter is no longer written as a damaged file, and a re-record can no longer collapse it (#5593).** M4A was encoded through a pipe; it now goes to a seekable temp file and is read back, as MP3 is. On a damaged chapter, re-recording one character's lines replaced the whole chapter with just those lines. The splice route and the audio-QA repair now refuse a chapter whose saved audio decodes shorter than its segments, with a message to generate the chapter again. M4A chapters rendered by an earlier version are not repaired. MP3 and Opus books were not affected.
- **Deleting a library voice no longer refuses over a book with no cast characters (#5491).** A confirmed book whose cast has no characters was never marked handled by `clearLibraryVoiceReferences`'s walk, so any book move during `DELETE /voice-library/:id?confirm=1` answered a retryable `409 scan_blind` although nothing was missed. The re-list now treats a book with no characters as out of scope (`workspace/move-relist.ts` passes the folder to the scope test, which may be async; the clear walk reads the cast), and the re-list's unchanged-epoch early return and the fan-out's series scope are pinned by tests (no behaviour change for those two).

## 📱 Companion app

- **Companion: a pairing deep link fills a pairing screen that is already open.** It was dropped when the screen was showing (for example after a 401 had opened it). The fields, the confirm banner and the read-only host now follow the newest link, and no second screen is stacked. On a screen a link opened, Scan QR now drops the link's banner and leaves the host editable, and a repeat of the same link applies again once a scan or an edit has moved the form off it (#5515).
- **A book you only streamed never saved your place for other devices (#5536).** The resume sync looked the chapter id up only in the local download rows, so a streamed chapter's position was never pushed. The lookup now falls back to the book detail, so a streamed-only or partly downloaded book's position pushes like a downloaded one's.
- **A scrub that outlasts a book switch no longer seeks a chapter the screen never showed (#5468).** In the Android companion, with the player showing one book while another (the car's) was loaded, holding a drag on the progress bar through the switch to the shown book could jump that book to a different chapter and clear its finished mark: `_seekFraction` checked the drawn chapter once per call, so the later updates of a drag that outlasted `activateBook` passed, and `_activateShownBook` returned `false` instead of awaiting the activation in flight. The drawn chapter is now captured once per gesture, for both the Slider and `WaveformBar`, so a drag is ignored once the book has moved on, and a call made during an activation awaits it. The APK needs a rebuild (`npm run apk:companion`) to carry the fix.

## 🔊 Generation quality & reliability

- **The speaker check's audition renders now say so in the server log (#5532).** After a chapter's last event, a Qwen `/synthesize` burst on the character's own tier (up to 8 clips, for a character whose in-book anchors are too few or split two ways; each under-length clip is retried once with a longer line, so up to 16 `/synthesize` calls) is the score pass building that character's voice reference (`auditionCentroid`), gated on `qa.speaker.enabled`, not on `qa.speaker.autoRepair`; it already ran and is unchanged, but only the sidecar's own lines showed it. `auditionCentroid` now logs one `[render-integrity] speaker-check reference: rendering up to N audition clip(s) ...` line before the first render, which also states the `/synthesize` call bound when the character has two or more evidence quotes.
