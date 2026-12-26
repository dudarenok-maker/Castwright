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

release-notes-next-version: 1.19.0

Cycle opened 2026-12-22 (v1.18.0 shipped; first PR of the new cycle reopens
this file per CONTRIBUTING.md "Release notes"). Populated PR-by-PR as the
v1.19.0 cycle progresses — do not reconstruct from git history at cut time.
-->

## ✨ Headline features

### Voice design without a Gemini key (new)

- **A keyless install designs voices with no setting change (#6222).** `analyzer.personaGeneration.engine` gains `auto` ("Automatic"), now the default: Gemini when a Gemini key resolves, otherwise the default analysis model (Ollama or an OpenAI-compatible endpoint). Installs with a key, and any engine chosen in Advanced settings, behave as before. `PERSONA_GEN_ENGINE=gemini` from the environment with no key counts as `auto`, and **Clean up** offers to remove that line. There is no fallback to another model: when Ollama is the writer and is not running, the design job stops and says Ollama cannot be reached. Setup, Model Manager and each design start point name the writer, which the server reports as `personaWriter`.

### Docker image and compose file (new)

- **`docker compose up -d` runs Castwright on Linux (#433).** Each release tag publishes `ghcr.io/dudarenok-maker/castwright` (`linux/amd64`, about 440 MB unpacked, CI fails above 600 MB) and then attaches the compose files to the release. `docker-compose.cpu.yml` drops the GPU; `docker-compose.amd.yml` passes in an AMD card (experimental, not tried on one); `docker-compose.lan.yml` adds HTTPS and device pairing on the host's network. Ollama is the `ollama` compose profile; `OLLAMA_URL` points at any other one. Local mode is published to `127.0.0.1` only and needs Docker Engine 28+. Tested on Docker Desktop; a native Linux GPU host is not confirmed. See `INSTALL.md`, "Docker (Linux)". Thanks to @famewolf for #4588: `npm run start:prod` exits and stops the container, so the image runs the server directly.
- **The rest is installed on first load (#433).** The image has no ffmpeg and no Python environment. The setup wizard installs a pinned ffmpeg and the runtime for the card (NVIDIA about 8 GB, AMD about 16 GB, CPU about 2 GB) onto the `/data` volume, from a tested list of exact package versions. A changed card is offered **Rebuild**; an image with changed requirements updates the runtime by itself at start.
- **Container behaviour (#433).** The in-app updater answers 409 and its controls are hidden. The library folder is always `/workspace`; a folder saved in the app is ignored.
- **A reachable Ollama counts as installed (#433).** `/api/ollama/detect` asks the configured URL for `/api/version` when there is no local binary. This applies outside containers too.
- **Docker follow-ups (#6264).** A home folder reached through a link is shown as `~` to paired devices on Linux and macOS too. A runtime job started during the boot card check keeps the voice engine to itself, a Rebuild or install is refused while boot is adding packages to the runtime, the check is waited for at most 11 s, and the wizard says when the card could not be checked.

### Voice engine on Transformers 5 (#1228)

- **The voice engine moves to Transformers 5, which clears CVE-2026-4372.** The pins are `transformers>=5.15.1,<5.16`, `huggingface_hub==1.33.0` and `qwen-tts-hf==0.1.1.post1`. `qwen-tts-hf` is a third-party build of `qwen-tts` with the unmerged Transformers 5 change (QwenLM/Qwen3-TTS#360), with the same `qwen_tts` import name, used until Qwen releases its own. The update downloads the new packages. In the trial on one NVIDIA card, Qwen and Coqui audio was sample-identical to the old packages; AMD and macOS were not tried.
- **Coqui 0.27.5 gets a stand-in for `isin_mps_friendly`,** which Transformers 5 removed and Coqui imports.
- **Leftover package record.** An in-app update leaves the `qwen-tts` record behind. The server removes the stale record at start, and a mismatched Qwen and Transformers pair makes the Qwen card offer **Repair**. Do not run `pip uninstall qwen-tts`: it deletes files of the new package.
- **Updating.** If the update is held back, update again and do not use **Repair** on v1.18: the old release can be left on Transformers 5, where Coqui does not import, and repairing Coqui there moves Transformers back to 4.x. From v1.16, if the update fails, stop the voice engine and try again. Source installs: bootstrap the sidecar again (`pip install -r requirements/<profile>.txt` in its venv) to get the new packages.

## ⚡ Analysis

- **The short stage-2 reply is now on by default (#2366).** `analyzer.stage2.outputShape` defaults to `compact`, by owner decision on 2026-12-24 and ahead of the on-box re-run. It is used for the `local` and `openai` analyzer engines only: Gemini keeps full text (`compact` and `shadow` alike) by owner decision on 2026-12-25, after the #6180 pilot, until the full format test says otherwise. It applies to English books with the dialogue-structure engine on and the attribution prompt unedited, to chapters without line breaks inside their paragraphs (most PDFs and hard-wrapped `.txt` files have them, and would otherwise be stored as sentence fragments; `[analysis:stage2-units] skipped: line breaks inside paragraphs ch=<id>`); any other call runs in full text, and a rejected reply falls back to one full-text call. Set it to `full` to opt out. The previous shape failed its first real-model run; the reworked one (each reply entry carries its line number, the word check accepts a cut contraction and the line's own tag, a reply with several unknown speakers is rejected, shadow mode records a character who loses their lines). The units prompt lists the cast in its own order and gives the text as the book prints it before the numbered lines (#6294): on 120 English passages 90.97% of speech words went to the right speaker against 89.81% for full text, with about 20% of its output tokens, about 23% of its time and 23% more input tokens (20 of the passages were used to pick the variant, and all are cut mid-scene). A units call refused for its size runs in full text: by the tokens-per-minute limiter (`fallback reason=over-tpm`), or by the provider with a 413, or a 400 naming a context, token or length limit (`fallback reason=over-limit`). The only Gemini calls with the shape are the #6180 pilot's. On-box acceptance (B112, E125) is still owed.

- **A chapter after an analyzer fallback is sized for the engine that will run it (#6263).** In both analysis jobs, the first phase 1 chapter after phase 0 had already switched (or after a switch during the local context warm-up) was chunked for the failed local or endpoint model, so a small window cut it into more sections than the fallback needs. In the whole-book job, the same applied to the first phase 0 chapter after phase 1 made the switch, which could also trim its cast list and raise a small-window warning for the model no longer in use. Sizing and the stage 2 format now come from one reading of the engine and model in use.

- **An analyzer fallback is recorded in the book state (#6266).** When an analysis run switches to its fallback analyzer, `state.json`'s `analysisProvenance` gains `fallbacks`: one entry per phase (0 = cast, 1 = sentences) with the target engine and model and the reason. `engine` and `model` stay the configured ones, a run without a switch writes no `fallbacks`, and nothing in the app reads it. The list covers only the run that finished: a resumed run does not carry an earlier run's switch, even for chapters it reuses. The front-matter check's switch is logged but not listed.

## 🛠️ Fixes

- **Dialogue in text with broken lines no longer goes to the narrator (#6303).** In a chapter with line breaks inside its paragraphs (many PDFs, hard-wrapped `.txt` and `.md`), the structure engine took each line for a paragraph, missed every quotation that ran over a line end and gave its speaker to the narrator: in our measurement 46% to 72% of the dialogue, although the model had named the right speakers. The engine, the second attribution pass and the script-review notes now read the chapter with its lines joined, where that can be done safely (English). In other wrapped chapters, finding no quotation no longer overrides the model's speaker. In the same measurement at most 0.4% of the dialogue now goes to the narrator. In chapters that cannot be joined, the engine also no longer corrects narration that the model gave to a character. A few PDFs with very uneven lines are not recognised and stay as they were. Prompts and stored text do not change. Books analysed before need a new analysis.
- **Assign on the Cast page now gives the character its own copy of the voice (#6243).** It used to write only the source's `voiceId`, so the pill read "Designed", the render stopped on the Kokoro fallback question, and designing a voice for that character changed the character the id was borrowed from. A new route, `POST /api/books/{bookId}/cast/{characterId}/copy-voice`, copies the designed voice and its current emotion variants; it asks before replacing a designed voice and refuses cloned ones. Characters assigned a voice this way earlier now read "Needs voice": assign the voice again or design one. A design, a preset pick or a quality tier for either character no longer changes the other one, except for two rows that already hold the same voice slot and `voiceUuid`: they share one voice file until the voice is assigned again, which gives the row its own copy. `PUT /api/voices/{voiceId}/override` and `POST /api/books/{bookId}/cast/tier` take a new scope, `book`: the id is then a character id, and only that row of that book is written.
- **On Linux the app no longer offers an Ollama install that could not work (#6138).** It downloaded a `.tgz` from an address that answers 404 and ran it with `bash`. The card in Model Manager and the setup wizard now shows `curl -fsSL https://ollama.com/install.sh | sh` with **Copy** and **Check again**. `GET /api/ollama/detect` adds `canInstall` (false on Linux), and there `installed` now means that an Ollama server answers: `ollama -v` exits 0 while the server is stopped, so it no longer counts. `POST /api/ollama/install` answers 409 `manual_install` there. Installing on Windows and macOS works as before, and Docker is unchanged. On Windows and macOS a stopped server still counts as installed, and the version shown is now the client's, not the warning `ollama -v` prints.
- **The "Design full cast" scope picker stays on screen (#6222).** It now opens from the button's left edge; it hung off the left of the screen at phone, tablet and desktop widths.
- **Voice engine runtime setup (#433).** An unfinished runtime is removed and installed again instead of answering "Already installed."; the voice engine is parked while its runtime is missing or being worked on and starts by itself afterwards; Linux `cpu` installs take torch from the CPU index, not PyPI's CUDA build; Qwen is not recommended without a graphics card.
- **A Docker runtime update now moves Coqui's packages too (#6265).** When a new image brings a new tested version list, the automatic update at start also runs the Coqui installer's pip steps if Coqui is installed; before, `coqui-tts`, spaCy, SudachiPy and the other Coqui packages stayed on their old versions without a message. It does not download the voice weights. A failure counts as a failed update, so Retry is offered and the next start tries again.
- **A fresh Coqui XTTS install no longer reports missing weights (#6136).** The installer now pins `coqui-tts==0.27.5`. 0.28.0 and later store XTTS v2 in the Hugging Face cache, but both weights detectors look in the TTS data directory. **Download weights** on the Coqui card repairs an install that already has 0.28.0 or later. It downloads about 1.8 GB again, and the first copy stays in the Hugging Face cache (`models--tts-hub--XTTS-v2`), where it can be deleted by hand.
- **PDFs with numbered bookmarks, wrapped headings or mid-page headings now split at their chapters (#6118).** Extractor version 8, PDF only; books pinned to 1-7 re-read byte-identically. A bookmark whose heading wraps onto two or three lines is now found. An outline that is not trusted as is, is retried with one leading number stripped from each title (`2. 1. Title` for a heading printed `1. Title`). Bold headings of at least 1.2x body size are read anywhere on the page, not only in its first 3 lines. The last two replace the version-7 result only when they add more than 2 chapters. A title page or contents list in the chapter style can become a short chapter, as can bold section headings in that style. Measurements: `docs/testing/6063-pdf-numbered-headings.md`.
