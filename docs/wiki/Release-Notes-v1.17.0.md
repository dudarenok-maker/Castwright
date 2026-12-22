Released 2026-12-15. [View on GitHub](https://github.com/dudarenok-maker/Castwright/releases/tag/v1.17.0).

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

release-notes-next-version: 1.17.0

Cycle opened 2026-12-11 (v1.16.0 shipped; first PR of the new cycle reopens
this file per CONTRIBUTING.md "Release notes"). Populated PR-by-PR as the
v1.17.0 cycle progresses — do not reconstruct from git history at cut time.
-->


**A reliability release.** v1.17.0 is mostly fixes, several of them for problems that cost a whole analysis or a whole install. The analyzer now sizes its requests to the context window a local or rate-capped cloud model really has, the in-app updater stops breaking the shared speech-engine environment on Windows, a Qwen3-TTS decode that never ends is cut off and flagged instead of stalling the sidecar, and malformed EPUB and MOBI files no longer stall or crash an import. The one new capability, a compact stage-2 output shape, is off by default and its on-box measurement is still owed.

> ⚠️ **Upgrade note:**
>
> - **Most of the updater fixes start with your next update, not this one.** An in-app update runs the old version's update code, so the update into v1.17.0 still runs v1.16.0's. The `npm ci` fix (#5769) does cover the update into this release; #5770, #5771, #5773, #5809 and the other `apply.ts` fixes (#5793, #5794, #5799) take effect from the update after it. - **Books you've already imported keep their text and chapter titles.** The EPUB/MOBI emphasis, quote-pairing, drop-cap and `&#X27;` fixes are extractor version 3, and legacy `.mobi` contents-page titles are version 4. To get them on an existing book, use Re-parse manuscript (it clears that book's cast and audio, as always) or replace the manuscript (#5563, #5564, #5512, #5572, #5734). - **Existing M4A chapters are not repaired.** A damaged M4A chapter, or one carrying the 43 ms timing offset, is fixed only when you generate that chapter again (#5593, #5666). - **Dev boxes:** Playwright 1.66.0 moves the bundled Chromium from revision 1255 to 1259. Run `npx playwright install chromium` once before `npm run test:e2e`, the visual specs or `scripts/render-brand-pngs.mjs`, or Playwright fails with "Executable doesn't exist" (#5873).

---

## ✨ Headline features

### ⚙️ Analysis fits the model's real context window — #5801, #5860, #5625

A model with a small context window, local or cloud, could have its prompt silently cut or run out of room to answer. Each of these paths now sizes the request to the window or token limit the model actually has. On a small window that means smaller chunks and a slower analysis, and a verbose or looping model can still truncate.

- **A short-context Ollama model was sent a window it didn't have (#5801).** `gemma2:2b` (8192 tokens) was sent `num_ctx` 32768 and Ollama silently cut it. Castwright now sends the smaller of `analyzer.ollama.numCtx` and the model's native context from `/api/show`, and sizes stage-1 sections, stage 2, emotion, instruct and script review to leave room for the answer. The running character list and the series characters carried in from earlier books now share one budget: this book's characters first (most frequent and most recent), then series entries by how many earlier books they appear in. On a small model some characters may not be linked to their earlier names; later passes partly repair that. A `context-window-too-small` warning appears once per model per run when the window can't hold the prompt or the lists were trimmed. A window smaller than the stage-1 prompt itself (`phi3:3.8b-mini-4k`, 4096) still runs, and Ollama still truncates it. The large-context step of the B102 measurement is still owed (PR #5852).
- **A long series could drop a chapter on a rate-capped cloud model (#5860).** On a Gemini/Gemma request-capped model, or an OpenAI-compatible endpoint with a saved finite tokens-per-minute limit, the character lists are now trimmed to that limit, with room kept for one validation retry. A series past about 165 entries no longer fails the chapter with `RequestExceedsTpmError`. The default flash-lite model is untouched. The retry's correction message now lists at most three issues, so a many-issue failure no longer overruns that reserve.
- **Falling back to a small-context target ended in `analyzer-truncated` (#5625).** v1.16.0's fallback guard sized the body for the prompt alone, so on a target under 32,768 tokens (a 16k Ollama `num_ctx` or a llama.cpp `-c 16384`) the model had no room to write. The guard now assumes an answer about 3x the body and splits further, including past the old three-halvings cap. Slower by design. On-box re-run owed: register row A117.

### 🔊 Runaway Qwen3-TTS decodes are cut off and flagged — #5578, #5930

On the A144 run, an audio-QA re-record of a near-silent German voice ran a Qwen3-TTS batch that never reached end-of-sequence for 21 to 25 minutes, until the sidecar recycled. Qwen decodes used to run to the model's default of 8192 tokens (655 s of audio).

- **A decode limit scaled to the text (#5578).** Each Qwen synth call now gets a token limit from the length of its text, never above 2048 tokens (163.84 s). It binds only on lines of 640 or more Latin characters (320 or more CJK); a Latin line reaches it only past about 1640 characters even at 10 chars/s. **It does cut long, normal CJK reads:** a slow Mandarin line hits 163.84 s at about 490 to 570 characters, and is cut and flagged. A take that hits the limit is marked suspect and re-recorded like any other, and Audio-QA Repair won't accept a re-record that hits it. Not capped: audition, clone, design and mint-audition calls. Real-model proof owed: register row A146.
- **Every normal Chinese or Japanese take of 12 or more characters was flagged suspect and re-recorded twice (#5578).** The audio QA expected 14 characters a second for every script. It now expects about 5 for Chinese, Japanese and Korean and 14 for the rest.
- **A re-record installed by the ASR content check kept the replaced take's verdict (#5930).** With the signal-QA gate on, the installed take now gets its own verdict, so a capped or silent re-record is flagged.

### 🔌 The in-app updater stops breaking the speech-engine install — #5769, #5770, #5771, #5773, #5809

Several ways an in-app update could fail part-way and leave the shared Python environment broken. As the upgrade note says, apart from #5769 these protect the update after this one.

- **Updates of launcher-started installs stopped at `npm ci` with `npm.cmd ci exited 1` (#5769, PR #5797).** The launcher runs with `NODE_ENV=production`, so npm skipped dev dependencies and the `husky` prepare step failed. Fixed on both sides: this release's `prepare` tolerates the old updater, and the updater now runs `npm ci --include=dev`.
- **On Windows, pip died with `[WinError 5] Access is denied` and left the venv half-overwritten (#5770, PR #5794).** The running sidecar had an ONNX runtime DLL mapped. The pip steps now run with the sidecar held down. If a sidecar Castwright didn't start, or one left running after the supervisor gave up, is still answering on the port, the update is refused instead.
- **The ONNX runtime swap could leave no runtime at all (#5771).** On Windows, cmd.exe read the `>=` and `<` in `onnxruntime-gpu>=1.26,<1.27` as redirection, so the step failed after plain `onnxruntime` had been removed. Commands are no longer run through a shell, and the swap now installs the GPU runtime before it removes the plain one, then repairs on failure. Repair is best-effort, not guaranteed: a failed download leaves the running version on the CPU runtime, and a failure like a full disk can leave no runtime until a Model Manager engine reinstall, which now re-runs the swap. A venv emptied by an interrupted swap is no longer reported healthy; that boot check works from v1.17.0's first start. The updater also used to drop the NVIDIA torch pre-install, which would have put CPU-only torch on Windows NVIDIA boxes at the next torch-pin bump.
- **A release that changed the GPU torch recipe was installed with the old one and failed the speech-engine step (#5809).** The updater now loads the install planners from the new release. If they're missing or produce a plan this release can't act on, the update stops before any pip call and the old version keeps running.
- **CPU and AMD installs compared the NVIDIA requirements hash (#5773).** The updater now compares this box's own overlay. `GET /api/upgrade/state` also returns to `idle` after the restart (only direct API callers saw the stale state).
- **Applying the version you're already running is refused (409 `same-version`)**, because the update's clear-the-folder step would delete the running release. The dialog disables Apply for it (plan 171).

### ⚙️ Stage 2 can return numbered units instead of every sentence (new, opt-in, English only) — #2366

The new `analyzer.stage2.outputShape` setting (`full` / `shadow` / `compact`, default `full`, so nothing changes until you switch it) splits each stage-2 call into numbered units and asks the model for one short `[firstWord, speaker]` entry per unit. On 109 measured English calls that is about 22% of today's output tokens. A reply that fails any rebuild check is discarded and the span is re-run in the full-text shape. `shadow` runs both shapes plus a control call and writes a record per call, for the measurement that decides whether `compact` becomes the default. That measurement is owed (register rows B112 and E125, [run sheet](https://github.com/dudarenok-maker/Castwright/blob/v1.17.0/docs/testing/2366-stage2-units-onbox-acceptance.md)).

## 📖 Import & manuscript

- **In EPUB/MOBI books, the `[emphatic]` tag split words and landed on punctuation (#5563).** A drop cap read `Q[emphatic] UINCE…`; it now reads `[emphatic] QUINCE…`, and the tag goes after leading punctuation. Extractor version 3.
- **One stray `"` inverted quote pairing for the rest of a chapter, so dialogue tags landed after closing quotes (#5564).** Pairing now restarts at every paragraph break; a hard-wrapped line still pairs across. Extractor version 3.
- **A decorative first letter followed by an empty block became a one-letter paragraph (#5512).** An empty block inside a word is now dropped; any other empty block keeps its paragraph break. **Known gap:** a drop cap followed by a space after the spacer still splits, as before. Extractor version 3.
- **`&#X27;` (uppercase hex) stayed literal (#5572).** It decodes from extractor version 3. (PR #5575 for all four.)
- **Legacy `.mobi` books showed "Chapter 3", "Chapter 4" even when the contents page names the chapters (#5734).** Chapters now take their titles from the contents page (`.azw3` was already fine). Extractor version 4; only legacy-MOBI output changes. Owed on real books: register row E126.
- **A malformed EPUB or MOBI could hold an import for seconds (#5662, #5708, #5765, #5805).** Several parse steps rescanned the text from every opener of a run of unclosed tags: 1 to 12 s on 40k to 140k characters, 21.8 s for one Calibre series read, 17.1 s for a legacy MOBI `<video` run, 4.5 s for a 40 KB title. They now run in linear time on both EPUB readers and the legacy MOBI reader, with output byte-identical at every extractor version (fuzzed against the old code and run over local book corpora, 0 differences), so no existing book changes. **Not covered:** nested reconstructed script/style tags in the raw-zip EPUB reader (1 s at 170k characters, accepted in #5735), and the KF8 reader's `replace` path, which wasn't patched or measured.
- **Some MOBI books failed with a bare `TypeError`, `RangeError` or XML error (#5728, #5617).** Media tags with no record index, a malformed contents-page chunk and empty contents anchors are now handled, so those books import; a contents chunk that still can't be repaired is dropped. A damaged or empty MOBI/AZW3 is now refused as an unusable file (415, "the file appears to be malformed") instead of a 500, on import, manuscript upload and replace; a zero-filled or truncated `.epub` gets the same treatment with a "damaged or incomplete" message. A damaged file isn't recovered; re-export it. The 242 previously-parsing books of the local corpus are byte-identical.
- **Parse-failure logs showed a plain `Error` with the wrong stack (#5513, PR #5541).** Built-in error classes and the parser's own stack now survive the parse worker. Responses are unchanged.

## ⚙️ Analyzer

- **A local model left a `/no_think` sentence in a chapter, saved as a narrator line (#5940).** With thinking off, a Qwen3-style template appends `/no_think` and the model could echo it. A sentence that is exactly `/no_think` or `/think` is now dropped, and a trailing one is trimmed off the last sentence; the token is kept when it's really in the book's text.
- **A used-up daily Gemini quota made an analysis wait until midnight and never end (#5530, PR #5540).** Every waiting and later call to that model now fails at once with "daily quota exhausted", the analysis finishes with those chapters failed and retryable, and a new analysis fails the same way until the reset. Gemini's daily reset is now taken as midnight Pacific (DST-aware), not UTC; OpenAI-compatible endpoints keep the UTC day. Found on the E9 on-box run.
- **After a fallback switch, progress lines and errors still named the dead primary (#5626).** They now name the engine that served each request, and the `switched to …` line is logged once per switch.
- **A cloud-escalation reasoning overflow named the wrong model in its headline (#5703).** With `analyzer.structure.escalation` set to `cloud`, the headline now reads "escalated to Gemini (<model>), which …".

## 🎙️ Voice design & casting

- **A revoked auto-linked copy of a cloned voice fell back to another voice, and an unrevoked one lost the book's language (#5766, PR #5789).** A cast slot still labelled designed can point at a library entry the auto-link relabelled cloned. Generation, splice, QA repair, the render-integrity audition and the pre-Generate clone check now treat that slot as cloned: an unrevoked copy renders with the book's language, and a revoked one stops the chapter. By owner decision it also inherits the clone refusals: with Qwen3-TTS unavailable it refuses instead of falling back to Kokoro, and a character routed to another engine is refused. A wrong-key read that also cleared a matching designed library voice reused on a non-English book is fixed.
- **A linked copy of a cloned voice carried across a series like a designed voice (#5811, #5858).** Series reuse and the manual "link to a prior book" now refuse it as they refuse a real clone. Book-2 characters matched to such a source get the link but no voice and need casting. Where a copy would be saved, a library entry that can't be read counts as a clone; the manual link answers a retryable 503. Existing book-2 rows holding such a copy are not migrated: re-analysis keeps their voice fields, they render while the source clone's consent holds, and need casting once it is revoked.
- **Deleting a library voice was refused with `409 scan_blind` over a book with no cast characters (#5491).** Such a book is now out of scope for the reference walk.
- **A voice delete or fan-out could miss a duplicate-bookId twin moved mid-walk (#5552).** A walk over a known-duplicate id now refuses on any book move (retryable `409 scan_blind`), as does a walk that can't read a folder's `state.json` at all. Twins with an unrelated rename mid-walk now refuse where they used to pass.
- **Every start logged an ENOENT stack for the voice library's `_candidates` folder (#5516, PR #5551).** Since v1.16.0 a clone sample creates that folder; it is now skipped quietly.

## 🔊 Generation quality & reliability

- **The batched-synth log line now records VRAM and names a batch before it finishes (#5578, #5874).** It adds the longest text, languages, VRAM before and after, and the peak sampled during the forward (about every 250 ms, so a shorter spike can be missed, and process-wide on the current card). A failed batch logs the same plus the error, and a start line means a batch killed by a recycle still has a name. This is evidence for a German-chapter VRAM recycle reported on an 8 GB card (reserved VRAM up to about 8.9 GB where English held near 6 GB). The cause isn't known yet, and nothing about batching or recycling changed.
- **The speaker check's audition renders didn't show in the server log (#5532).** A Qwen `/synthesize` burst after a chapter's last event (up to 8 clips, up to 16 calls with retries) is the speaker check building a character's reference. It now logs one line before the first render.
- **A scoring pass kept working on a chapter whose take had changed under it (#5667).** The chapter now leaves the pass at the first refusal and the warning is logged once per chapter, not once per character. Nothing was ever written against the wrong take. A character whose lines were only in that chapter may now audition until the queued re-run.

## 🎧 Listening & export

- **M4B chapter titles and descriptions turned a line break into a literal `n` (#5854).** `The\nTide` read back as `ThenTide`. Descriptions now keep the line break and every other tag folds it to a space. A lone CR no longer cuts a title short, and a trailing backslash no longer swallows the next tag (the narrator credit, the album or the synopsis).
- **A longer AAC/M4A chapter could be written as a damaged file, and re-recording one character's lines then replaced the whole chapter with just those lines (#5593).** M4A is now encoded to a seekable file, and splice and audio-QA repair refuse a chapter whose audio decodes shorter than its segments, asking you to generate it again. MP3 and Opus books were not affected.
- **M4A audio ran about 43 ms behind its timings, so each re-record cut its window that much early (#5666).** New M4A chapters are written as a normal MP4 whose edit list skips the encoder's priming frame. Existing M4A chapters keep the offset until generated again.
- **Twin books with the same id lost one book's export from the list (#5511, #5618, #5695, PR #5591).** Export jobs are now kept per book. A deleted book's export rows go with it, including a folder removed outside the app; a renamed book deleted from its unreadable row is covered only when its folder still has a readable export manifest.
- **The A/B review panel read "Segments changed 0 of 0" after a splice, and offered Accept all / Reject all on a whole-take revision (#5670, #5668).** "Reject all changes" then "Commit selection" kept the new take and discarded the old one. The empty count is now hidden, and the bulk buttons appear only on a per-segment revision; "Reject draft" remains the whole-take reject.
- **On a phone the A/B player panned sideways (#5668).** The A/B cards stack in one column below `sm`.
- **Below about 1100 px the mini-player's waveform drew over the speed and issue buttons, and the phone Close button was off-screen at 32x32 (#5804).** Below 1280 px the scrubber now has its own row, and below `sm` the controls wrap into three rows. On a touch screen every mini-player control and menu item is a 44 px target at every width. The speed, sleep and volume menus scroll on a landscape phone, and an armed end-of-chapter sleep timer shows as a moon icon.
- **Listening time from a phone east of UTC was refused for part of every day (#5514).** The listen-stats route now accepts a date up to 14 h ahead of the server, not 5 minutes.

## 📱 Companion app

- **A book you only streamed never saved your place for other devices (#5536).** Streamed and partly downloaded books now push their position like downloaded ones.
- **A book you'd just downloaded could be the first one the storage cap evicted (#5732).** The cap now skips the book just downloaded and any with a download in flight. If only protected books are left over the cap, the library stays over it until the next pass.
- **Auto-delete finished chapters only ran after a download (#5535).** It now also runs at startup and after each auto-sync, and never touches the book the player holds.
- **One out-of-range day (a phone clock reset to 1970) stopped a book's listening time from ever syncing (#5597).** The flush retries day by day and drops only a day it can prove impossible.
- **Holding a scrub through a book switch could jump the shown book to another chapter and clear its finished mark (#5468).** A drag is now ignored once the book has changed. The fix needs a rebuilt APK (`npm run apk:companion`).
- **A pairing deep link was dropped when the pairing screen was already open (#5515).** The open screen now takes the newest link.
- **Backing out mid-pair kept the old connection until the next launch, while the new credentials were saved anyway (#5616).** Back is ignored while a pair is in flight.

## 🔌 Server & launcher

- **After a hard kill, the next start could refuse with "another Castwright server … already owns the TTS sidecar" (#5531, #5908).** The OS had handed the dead server's pid to another program. The owner note now records the owner's start identity, so a reused pid is recognised. On Windows, a cold PowerShell (about 5.4 s measured on a loaded CI runner) could also time out the lookup and refuse; it now retries once with 15 s, so the worst case is about 20 s per lookup before the refusal. A note from an older version falls back to the start-time rule, where a forward clock step of more than 2 s can make a still-running older server look like a reused pid.
- **`npm start` reported `[FAIL] Services did not come up within 60 s` when the server and Vite ran on non-default ports (#5785).** It now waits on the ports from `server/.env` and Vite's env files. When Vite's `/api` proxy points at a different port from the server, it stops at once and names both ports and the change to make. A lone `PORT` in `server/.env` still fails, now immediately with the fix named.
- **With `LAN_HTTPS=1` and no mkcert certs, `npm start` proxied to the wrong scheme and port (#5806).** It now serves plain HTTP on `PORT` and prints one warning naming `npm run install:cert-mobile`.
- **`npm run stop` and `npm run stop:prod` from an installed release folder printed "nothing to stop" and left the app running (#5772).** Both now look in the install's `.run` as well, and `stop-app.mjs` skips a pid that now belongs to a newer process.
- **A by-hand `npm run start:prod` in a release folder wrote `node-refused.log` into that folder, which the next upgrade replaces (#5784).** It now goes to the install's `logs`. `server.log` and `server.err.log` still land in the release folder on a by-hand run.
- **Pausing, seeking or closing the player mid-stream logged a 500 error (#5669).** A client abort is now a debug line. The cover, share and companion routes, which used to answer a failed send with a bare 500 and no log, now log it (#5790).

## 🏗️ Under the hood

- **Root dependencies (#5873):** `react-router` 8.5.4, `@tanstack/react-virtual` 3.14.34, `vite` 8.4.2, `@playwright/test` 1.66.0 (Chromium 159 → 160; see the upgrade note) and dev tooling. Linux and Windows visual baselines passed on Chrome 160.
- **Server dependencies (#5872):** `@google/genai` 3.9.0, `openai` 7.72.0, `express-rate-limit` 8.7.6, `sax` 1.6.1, `undici` 8.14.1. `sax` 1.6.1 rejects some numeric character references 1.6.0 accepted; the MOBI contents repair now writes the raw character, so titles are unchanged, and an EPUB carrying one in its package files takes the raw-zip reader. The 13 `undici` advisories are in parts of it the server doesn't use.
- **Companion dependencies (#5919):** `drift` 2.36.0, `mobile_scanner` 7.5.1, `cupertino_icons` 2.0.0 and `flutter_secure_storage` 11.2.0, which keeps reading pairings saved by 10.x ([evidence](https://github.com/dudarenok-maker/Castwright/blob/v1.17.0/docs/testing/android-secure-storage-10-to-11.md)). `build_runner` stays where it was.
- **Golden-audio (#5517):** the instruct golden's probe voice is pinned to its own folder, and the loudness bless tolerance is 3.0 dB (was 0.4), set from the measured run-to-run spread. Test-only; the on-box re-bless is owed as register row A145.
- **`scripts/measure-attribution.mjs` rewrote `state.json` and rotated backups in the library it measured (#5586).** Its only write is now its report. A book it already rewrote keeps the healed file, with the pre-run copy as `.bak.1` until that book is next saved.

---

**Full changelog:** v1.16.0...v1.17.0
