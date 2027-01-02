---
status: active
shipped: null
owner: dudarenok-maker
---

# 316 — A book backup that brings everything back

> Status: active
> Key files: `server/src/export/build-portable-book.ts`, `server/src/routes/exports-portable.ts`, `server/src/import/scan-import-folder.ts`, `src/routes/index.tsx`, `src/components/listen/listen-download-section.tsx`
> URL surface: Listen, "Portable bundle" tile; Library, "Import portable bundle"
> OpenAPI ops: `GET /api/books/{bookId}/export/portable`, `POST /api/import/portable`
> Issues: #6396 (cast and text corrections are missing), #6462 (import stops at 50 MB). Builds on plan 75.

## Benefit / Rationale

- **User:** a restored book has its cast, voice choices and text corrections. Today it has none of them, and says the cast is confirmed. A backup of a normal-length book (365 to 567 MB of audio) can be imported at all.
- **Technical:** the import no longer holds a whole book in memory.
- **Architectural:** one list says which book files travel, and packer and importer both use it.

## Owner decision (2026-12-27)

Voice files stay out. The backup keeps which voice each character has. On another computer, designed and cloned voices must be designed or cloned again before new audio is made; existing audio plays. The tile and the guide say so. Importing voice files waits for the safety work in #485.

## Design

### 1. What travels

New file `server/src/workspace/portable-files.ts`, used by packer and importer:

```ts
export const PORTABLE_CAST_FILES = ['cast.json', 'cast-id-history.json', 'cast-merges.json', 'cast-merge-suggestions.json', 'cast-reuse-carryover.json'] as const;
export const PORTABLE_EDITS_FILE = 'manuscript-edits.json';
export function checkPortableCast(bytes: Buffer): string | null;   // null = fine, else what is wrong
export function checkPortableEdits(bytes: Buffer): string | null;
```

`checkPortableCast`: valid JSON (a leading BOM is allowed, as `readJson` allows it), an object with a `characters` array, and every row an object with a non-empty string `id`. `checkPortableEdits`: a valid JSON object, and `sentences`, when present, an array.

The files sit at the top level of the zip under these names, after `manuscript-hints.json` and before `audio/`: the cast files in list order, then the edits. A file that is not on disk is left out. `cast-reuse-carryover.json` travels because after a re-parse, and before the next analysis, it is the only place that holds the voice choices. `PORTABLE_SCHEMA_VERSION` stays 1: an older release skips names it does not know.

Still left out: `revisions.json` (it points at earlier takes that do not travel), `script-review-pending.json`, `restructure-edits-journal.json`, analysis state, listening progress and stats.

### 2. Export reads one moment in time

An autosave can land between two reads. The export job opens one short `withBookOpRetry(bookId)` span (a chapter commit can hold the book longer than one wait). In it:

- `consumeRestructureEditsJournal(book)`, so an interrupted chapter change is finished first. If a journal exists and another job is registered for the book, or the journal is still there afterwards, the export answers 409 with the sentence of `PendingRestructureJournalError` (the sentence of `state.json` when that file is the reason);
- the parsed `state.json` (never its raw bytes: recovery and migration would be lost; after a replay it is read again, never from an older copy of a file that is only hidden), and the bytes of the cast files, the edits, `change-log.json` and `manuscript-hints.json`.

The cover is read and the audio files are listed inside the span; sizing and reading the audio, reading the manuscript and building the zip stay outside it. `BOOK_GONE` answers 404. The 409 is decided before the route's catch-all, which turns everything else into its fixed 500.

`cast.json` or `manuscript-edits.json` that fails its check fails the export: a backup never drops them silently and never contains what the import would refuse. The other files ship as they are, with a warning in the log when they are not JSON.

**An unfinished chapter change and a hidden file (#6856).** While the journal is there, `state.json` is read from the main file, asked twice. An older `.bak.N` answers only for a cut-off write (no main file, the write's marker still beside it): then the older copy is the current state, and the replay judges it like any other, so a chapter change cut off inside its own `state.json` write is discarded and a change that landed before a later cut-off write is replayed. A replay that cannot read the edits or `state.json`, or fails to read the journal with anything but `ENOENT` (a scanner's lock), keeps the journal; a journal that is read but does not parse is discarded. The export answers 409 `restructure_pending` then, and also when a replayed change's edits are missing from the second look at the files. Chapter changes answer 409 `restructure_pending`, the startup sweep leaves the journal for the next start, and the automatic backup takes no snapshot from an older copy. Registering an analysis run discards it only when the file it needs is really gone (missing at both reads and at a further look), so a book whose edits or `state.json` are lost can be analysed again. A file that is there but locked (the journal, the edits or `state.json`), or one whose hide has ended by that further look, refuses the registration and keeps the journal. A sentence save finishes a pending change before it writes (#7044), so does a merge of characters (#7048), and so does any other long job registering (a render, voice design, script review, scoring, an audio fix, an export), but only for a change that moves no line: such a job would refuse every sentence save while it runs. A replay that moves no line leaves the joined-line marks as they are. The page numbers the new piece of a split line above the joined-away numbers too, because after a change that leaves gaps the analysis cache can hold one, and a reload drops a line whose number the cache lacks unless it is above every number cached for the chapters the edits have lines in (a re-analysis takes an excluded chapter's lines out of the edits while the cache keeps them, and the page cannot number above what it cannot see). When that change renumbers sentences (its journal's remap moves one, whether or not the replay still had them to write), a save whose `baseRevision` does not name `sentences` answers 409 `stale_revision`; a save that names them is judged against them as usual. A rename and a title refresh renumber nothing, so the save goes through. So does an include/exclude toggle, which leaves every sentence and its number as they were, gaps included; it renumbers only when it re-attaches a sentence of an unknown chapter, or removes an empty chapter that comes before sentences. It answers 409 `restructure_pending`, writing nothing, when the change cannot be finished or a job is registered for the book; a merge does the same. A merge that met or finished a stopped change marks the page as below. The page keeps a save answered `restructure_pending`, shows the server's sentence once per pending change (again after a sentence save got an answer that ends it, or another book was opened) and sends it again with the delays of a failed connection. After that answer, after a failed reorder, merge, split or include/exclude toggle, and after a sentence save refused as `stale_revision`, the page's sentence saves carry the revision it read until it reads the sentences again. A refusal with `book_busy` or `analysis_running` comes before the route looks at the book, so it leaves no such mark. The re-read after an analysis learns the sentences' revision.

A chapter change reads `state.json` the same way, with or without a journal: a main file that cannot be read, outside a cut-off write, is 409 `state_unreadable` and this change writes neither the chapter list nor the sentences (an earlier pending change may have been finished first, in the same request). A book left with only `state.json.bak.N` and no marker is refused too, until something else writes `state.json`. So the sentence names the way out, a save from Edit details in the book's menu in the library, which needs one changed field. The same sentence is what a kept journal answers (chapter change, export, analysis start) when `state.json` is the file that cannot be read; otherwise the journal's own sentence says the last chapter change could not be finished. "Back up now" shows the `state.json` sentence whenever it could read no copy it may use, or found none at all. It takes that reason from the read that failed, so a file that is back a moment later still gets it. With no chapter change pending, the export and the backups use the same rule (#6928): see below.

**No chapter change pending (#6928).** The export, "Back up now" and the automatic backup read `state.json` the same way, so a main file that is hidden, gone or locked is never replaced by an older copy. A file the looks missed but the existence check then finds is read once more. The export answers 409 `state_unreadable` and "Back up now" 409, both with a fixed sentence; neither writes a file. The export decides this only after it has seen that no journal is pending, so a pending change is still finished first. The automatic round skips that book and backs up the others; for a hidden or lost file it logs one line with the book's id, and for a locked one a line with the book's folder id (#7044). A book saved only once, with no older copy, still exports.

Limits:

- The replay looks for the journal once. A journal that is missed at that one look cannot be told from no journal, even when the export saw it a moment earlier: that backup can mix old and new, and a chapter change that misses it mixes the book for good.
- A chapter change while `manuscript-edits.json` is hidden answers 409 `sentences_unreadable` and writes nothing (#6912), when the book has a sign of sentences: a confirmed cast whose `cast.json` is there, or an analysis cache that holds some. On a parse-fallback book, a check that found the file missing or held is made again once it can be read; a change whose check was still made without the file asks to try again and never says "re-parse". A book with neither (for example one restored from a 1.18.0 backup, which has no `cast.json` and no cache) is changed as if it had no sentences: the file is not written, so nothing is erased, but its sentences stay on the old chapter numbers. Limit: the same happens when `cast.json` is hidden at the same moment as `manuscript-edits.json` and the book has no cache (every book just imported from a backup). Limit: a 1.18.0 restore whose analysis stopped after cast detection has a `cast.json` and no sentences, and is refused until a re-analysis saves its lines (Re-analyse on every chapter in the Generate view, then once more).
- An analysis registration whose looks are all covered by one hide reads the file as gone and discards the journal. If that run is then cancelled, the book stays mixed.
- A journal or edits file that stays unreadable refuses analysis until it can be read again or is removed. The refusal says the last chapter change could not be finished; it does not name the file.
- The save that brings back a lost `state.json` takes the copy from before the last write. After a finished chapter change `.bak.1` is a matching copy of the new list (#6929). If both tries at that copy failed, the chapter list and the sentences do not match until the next save. Books already in that state are not repaired.
- An app stopped between the write of `.bak.1` and the sentences, followed by the loss of `state.json`, brings back the new list over the old sentences. The next start, export or chapter change finishes the change. A sentence saved before that is refused with 409 `restructure_pending`, because `state.json` cannot be read, and nothing is written; the page keeps the typed text and sends it again (#7044). A merge of characters sent before that is refused the same way (#7048).
- A render started after a failed reorder, merge or split does not finish the change: finishing it there would let a page that saw nothing save on the old chapter numbers. Sentence saves answer `restructure_pending` while the render runs, and the page sends a kept edit again only with the next edit or when asked to save.
- While a change is pending and `manuscript-edits.json` is gone, every sentence save and chapter change is refused, after a restart too, until an analysis run.
- Only a page that saw a failed reorder, merge, split or include/exclude toggle, a `restructure_pending` answer, a merge that met or finished a stopped change, or a sentence save refused as `stale_revision`, sends the revision it read with its next sentence save. A page that saw neither (a second tab left open, or a page that read the book again while the change was still unfinished and has not saved since) sends its first save without one: if the server's next start, an export or a merge of characters in another tab has finished the change by then, that save is accepted on the old chapter numbers and the book is mixed (#7044). A failed title refresh leaves no mark either.
- A write marker can stay beside a good main file: the app stopped between the rename-in and the marker's removal, the marker's delete failed, or the book was saved within 30 seconds of a crash. Until a later save clears it, a main file missing to both a read and a `stat` reads as a cut-off write, and a chapter change then mixes the book, as on `main`.
- Other writers of `state.json` (`updateStateJsonLocked`) still fall back to an older copy of a hidden main file (#6904).
- Opening a book, a sentence save, a merge of characters, a render, a re-record and an audio repair wait up to about a second for a hidden `manuscript-edits.json` on a book with a sign of sentences (#6933). A file away for longer is taken as gone: a book that is opened then shows the lines of the analysis cache, a save with lines is written and can lose the marks of emptied chapters, and an empty list is refused with 409 `sentences_unreadable`. An analysis, of the whole book or of one chapter, that starts while the file stays away past the wait writes the cached lines over the saved ones, and loses the marks of joined lines and emptied chapters too if the file is still away when the run saves.
- A book with a confirmed cast whose `manuscript-edits.json` is really gone cannot merge characters until its lines are saved or analysed again (#6933).

**Files briefly hidden, and a missing cast (#6714, owner decision 2026-12-29).** Every optional file that one look misses is looked for once more, all of them after one wait, and `state.json` is asked for again. When `state.castConfirmed` is true and there is still no `cast.json`, the export still serves the download, writes no copy into `exports/` (an earlier one stays byte for byte) and sets `X-Backup-Missing-Cast: older-copy-kept | no-older-copy`.

`buildPortableBundle(bookDir, state)` keeps working for its tests: without a snapshot it reads the files itself.

### 3. Import into a free folder, or as a renamed copy

- The two checks run on the entries. A failure is `InvalidBundleError('malformed_cast' | 'malformed_edits')`, a 400, with nothing written. The other cast files are staged as they are; one that is not JSON is dropped with a warning, as bad hints are today.
- They are staged under `.audiobook/`, byte for byte, except in section 4.
- `sentencesPredateChapters`: when the bundle carries the edits, the marker in the bundle's own `state.json` is kept, because it describes those edits. Without the edits it is dropped, as today.
- The 201 answer gains `restored: 'complete' | 'no-cast' | 'not-confirmed'`. `no-cast`: `state.castConfirmed` is true and there is no `cast.json` entry with characters (a backup from an older version, or of a book restored from one). `castConfirmed` is not cleared, because that would send a finished book back to the cast step. `not-confirmed`: `state.castConfirmed` is not true.
- **A book whose cast was not confirmed** is analysed again after a restore, because the analysis cache does not travel, and that run writes new sentences. The app says so (section 7). For a confirmed book the saved text is used as it is.

### 4. A copy beside its original gets its own voices

When another book in this library already has the bundle's `bookId` (`bookIdTakenIn`, not "the new book got a new id": a renamed import always gets one), the copy's rows would point at the original's voice files, and a design in one book would change the other. Marks on the rows do not prevent that: a design finds rows by the file they render from, and most rows have no mark it reads.

So the import makes voice files for the copy, inside the library. New exported function beside `mintVoiceCopy` in `server/src/routes/qwen-voice.ts`:

```ts
/** #6396: `rows` stop sharing Qwen voices with the original book; `undo` removes what was made. */
export async function mintVoicesForBookCopy(rows: CastCharacter[], originalBookId: string): Promise<{ rows: CastCharacter[]; undo: () => Promise<void> }>;
```

- Rows are grouped by key (`qwenStorageKey(row, row.id)`), with or without a Qwen slot. One `mintVoiceCopy(key, true, true)` per group, and every row of the group gets the new `voiceUuid`. The third argument records on the new voice which key it was copied from: the copy's chapters were rendered under that key, and without the record the changed-voice check would report every one of them. A design in the copy drops the record. A row with a slot gets its slot built anew, as `readRowForDesign` does; a row without one gets none.
- A group with no voice file and no slot (nobody designed that character yet) gets a fresh `voiceUuid`, recorded with `recordSeparatedVoice(uuid, UNNAMED_OWN_STAMP)`. Otherwise its first design in one book would be written onto the other book's row. `undo` removes that record too.
- Every row of the copy gets the original's `bookId` in `declinedVoiceFrom`, so a later analysis does not link the copy back. It is added to the array directly, not through `withDeclineMark`, which also ends a voice shared by two characters of the copy.
- The voice is left as it is for a library or cloned slot (My voices), for a slot whose voice file is missing, and for a row whose `voiceUuid` is a My voices entry's (`isLibraryVoiceUuid`, PR #6461) even when its slot has no `libraryUuid`. A clone's file is never copied.
- A voice that is being saved at that moment refuses the import with 409 and that error's own sentence. Nothing is placed, and the copies made so far are removed.
- The rows of `cast-reuse-carryover.json` go through the same step when `cast.json` is absent or has no characters. A damaged file has no usable rows and is placed as it is (#6868).
- The copies are made before the path claim is taken, on an unlocked look at the library's ids. Under the claim the question is asked again; if the answer changed, the copies are undone and the import starts over once, then refuses with "try again". A later failure undoes them only while no cast naming them is on disk: once an overwrite has placed `cast.json` or the carryover, they stay.
- Known effects: a row that followed a third book's voice stops following it in the copy. In a series, preset and engine changes made for the whole series still reach both books, as between any two books of a series.

### 5. Import over an existing book (`onConflict=overwrite`, API only)

A bundle with no edits, no `cast.json` and no `cast-reuse-carryover.json` behaves exactly as today. Otherwise, under the path claim, in this order:

1. The existing `state-json` hold and rename loop: `state.json`, hints, the edits, then the rest except the cast files. `state.json` lands with `sentencesPredateChapters` set whenever the target has local sentences or the bundle carries edits, so a crash from here on leaves the safe answer. A bundle with a cast and no edits removes the local edits in this hold: they name characters of the old cast. A bundle with edits, or with a cast, removes the local `script-review-pending.json`.
2. After that hold is released: `withCastLock(targetDir)`, then the cast history lock (new export `withCastIdHistoryLock(bookDir, fn)` in `store/cast-id-history.ts`, same key as its other functions). In it the cast files are replaced as a set: a file of `PORTABLE_CAST_FILES` that the bundle does not carry is removed. This step runs only when the bundle's `cast.json` or `cast-reuse-carryover.json` holds characters: any other bundle leaves the local cast files alone (#6940). A damaged `cast-reuse-carryover.json` (`savedVoicesDamaged`, #6868) is never lost here: a local one, or one that cannot be read at that moment, is renamed to `cast-reuse-carryover.damaged-<time>-<id>.json` before it is replaced or removed, and one in the bundle is placed byte for byte, so that the next analysis stops and asks. When the bundle holds no characters beside it, it is placed only if the local book has no voices either: no characters in `cast.json` or in a good carryover.
3. The analysis cache of the kept `manuscriptId` is cleared (`clearAnalysisCacheWithRetry`). This and the two `removeManuscript` calls stay in the existing `finally`, and run whenever the bundle's `state.json` landed, also when step 1 or 2 failed: otherwise an analysis started after the failure would replay old chapters. Steps 4 and 5 run only when 1 to 3 succeeded.
4. The marker is taken off through `updateStateAtDir` (`book`, then `state-json`), after the first hold is released, unless the bundle's own `state.json` has it and the bundle carries the edits.
5. The chapter takes are installed, as today.

Holding the two locks one after the other keeps the documented lock order. A failure in steps 1 to 4, once `state.json` landed, leaves the marker on if it was set. A failure in step 5 is reported as today, with the marker already settled. The error reaches the caller, and importing again repairs the book. Section 4 applies when the book keeps an id other than the bundle's and another book has the bundle's id.

### 6. Large backups (#6462)

- The importer takes `importPortableBundle(source: Buffer | { path: string }, opts)`. From a path it opens the zip there; `audio/` entries are streamed into the staging folder, every other entry the importer uses is read into memory, and an entry it does not use is never read (of the `cover.*` entries, only those tried for the one cover). A non-audio entry it reads that is over 100 MB is `InvalidBundleError('entry_too_large')`. It must not depend on the order of entries. On every exit the zip is closed and open streams are ended **before** the staging folder is removed: Windows keeps an open file. `assertContained` stays on every staged name.
- The route writes the upload to a file in a fresh `makeStagingDir()` (multer `diskStorage`), with a limit of 4 GB. multer runs inside the handler's own `try`/`finally`, so an aborted or refused upload is removed too. Over the limit: 413, `error: 'bundle_too_large'`, message "This backup is larger than 4 GB, so it can't be imported here."
- Node ends any request that is still arriving after 5 minutes, which a phone or laptop on Wi-Fi reaches with a normal book. Every HTTP and HTTPS server the app starts sets `requestTimeout` to one hour.
- An import needs about twice the backup's size in free disk space for a short time. The guide says so.
- The export still builds the zip in memory, as today. Changing that is out of scope.

### 7. What the app says

- Tile: "Everything in this book: text and your corrections, cast, audio and cover. Designed and cloned voices are not included."
- After an import: `complete` "Imported: {title}" as today. `no-cast` "Imported: {title}. This backup has no cast, so voice choices and text corrections may be missing." `not-confirmed` "Imported: {title}. Its cast wasn't confirmed yet, so the book needs to be analysed again."
- After an export flagged `X-Backup-Missing-Cast` (#6714), a warning toast: "This backup has no cast, so voice choices are missing." followed by " Your earlier backup was kept." for `older-copy-kept`.
- A refused import **or export** shows the server's sentence, not raw JSON. The sentence is in `message`, or in `error` when there is no `message` (`book_busy`).
- `docs/wiki/Exporting.md` and `docs/wiki/Library-Management.md` say what is and is not in a backup, that voices must be made again on another computer, that a book is best backed up after its cast is confirmed, and the disk space note. Plan 75's layout, excluded files, conflict table and size note are brought up to date.

### 8. A damaged book is restored from its snapshots (#7012)

Damaged, as in the library scan: there are state files (`state.json` or its rolling copies) and none parses, also when `state.json` itself is missing. A file another program holds is not damaged (503).

- Snapshots are found by `manuscriptId`, read from the damaged files and their neighbours, never by title or folder. None is offered when that is not certain: no id, two book ids, a readable book with that id, or another damaged folder with it. The answer is then 409 `snapshots_uncertain`, not an empty list. A snapshot of another import is marked and asked about as in the normal list (#7018); the book's own id is the one `state.json` still names. When it names none and the other files name two, every snapshot is marked.
- A damaged row is named by `idFromFolder=1` and `folder`, because its id can be a healthy book's too.
- The damaged files are copied to `<name>.damaged-<stamp>`, the snapshot takes their place, and the normal restore runs under the snapshot's book id. The book is marked for a new analysis unless its saved sentences fit the snapshot's chapters. A second try keeps no second copy of a damaged file.
- "Fit" means all of this; anything unclear marks the book, because a wrong "fits" would mix chapters up:
  - The chapters are known. A book whose chapters were ever changed has a `manuscript-hints.json`; its **newest** entry has to match the snapshot. Without that file they are the manuscript as parsed, and its titles have to agree with the snapshot's (except one the user gave): a re-parse or a new manuscript deletes the file, and the snapshot can be from before it.
  - `judgeParsePairing` pairs the sentences with these chapters, no sentence is of a chapter the snapshot does not have, and a chapter with short lines only holds at least four fifths of them.
  - The text extraction is the same (#4217). When the damaged `state.json` no longer names its version, the snapshot's version and the current one have to give the same chapters.
  - No damaged state file says that its sentences are already outdated.
- A marked book needs a new analysis and its line corrections are not carried over. The card and Account say so before the restore.
- When the list answers 404, the page reads the library again, so the row shows what the book is now.
- The library card and table row, and "Restore from backup" in Account, offer it. Account has no "Back up now" for such a book.

Limits:

- Files that are all zeros in a book never analysed leave no id: no snapshot is offered.
- If the same book was imported again and took the id, nothing is offered until that copy is deleted.
- A snapshot from before the chapters got their `uuid` (a book never opened since its import) matches no hints entry: if the chapters were changed later, even only renamed, the book is marked.
- A book imported before v1.16 has no extraction version in its snapshots. If its text reads differently today and the damaged `state.json` names no version, it is marked, even if nothing was changed.
- When `state.json` names no import and the other files name only one, that one is taken as the book's own. If it is an older import's, its snapshot is listed without a mark.
- The search and the check of the sentences run under `book-path-claim`, because the rule has to hold until the write. On a slow disk with many snapshots an import, rename or delete can wait for its 10 s limit and is then refused.
- A snapshot is at most as new as the last backup. Later changes to details and chapters are lost; sentences, cast and audio are separate files and stay.
- The `.damaged-…` files stay in the book folder. Nothing cleans them up.

## Tasks

All tasks ship in one PR: between tasks 2 and 3b a copy still uses the original's voice files. Task 3a and everything after it need PR #6461 merged.

1. Export: sections 1 and 2.
2. Import into a free folder or as a copy: section 3, with `restored` in `openapi.yaml`. Until task 4 an overwrite ignores the cast files and the edits.
3. A copy gets its own voices, section 4. 3a: `mintVoicesForBookCopy`. 3b: its use in the import and the route.
4. Import over an existing book: section 5.
5. The importer reads from a file on disk: section 6, first point.
6. The upload route and the request time: section 6, the rest, with the 413 in `openapi.yaml`.
7. What the app says, and the two release notes: section 7 without the guide pages.
8. Guide pages and plan 75.

## Invariants to preserve

- A bundle never carries a voice file, a voice sample or the listening position.
- `state.json` in a fresh import is written under the `state-json` lock of its final path; a cast written over an existing book is written under its cast lock. The guard test cannot see this write, so a test holds the lock and sees the import wait.
- Lock order in CLAUDE.md is unchanged. No new lock class.
- A round trip of a book through export and a fresh import gives the same `cast.json` and `manuscript-edits.json` bytes when the original is not in the library.

## Test plan

### Automated coverage

- Vitest server: `build-portable-book.test.ts`, `exports-portable.test.ts`, `scan-import-folder*.test.ts`. The reporter's case end to end through the two routes: three characters, one corrected sentence, export, delete the book, import; the state answer has the same three characters and the corrected sentence, `castConfirmed` true.
- A copy beside its original, for a book in a series and a standalone one, with one row of each kind (a `voiceUuid` and no `voiceId`; a `voiceId` equal to the row id; neither; another row's `voiceId`; a My voices row; a row whose voice file is missing; a character nobody designed yet; a row on a My voices uuid whose slot has no `libraryUuid`): a design in the copy leaves the original's voice files and cast rows byte for byte the same, and the other way round.
- Overwrite: the cast set is replaced whole; a failure in each of steps 2 to 4 of section 5 leaves the marker set, the analysis cache is empty after a failure in step 2, and a second import repairs the book.
- A bundle over 50 MB imports from a file on disk.
- Vitest frontend: tile text, the three toasts, the refused import and export messages.

### Manual acceptance walkthrough

1. Export the largest book in the library (about 600 MB of audio), import it in a second workspace. The cast page, a corrected sentence and the audio match.
2. Import it again beside the original. Before any design, the copy shows no changed voices. Design a new voice for one character in the copy. The original's character sounds as before.

Owed: row A160 of [`docs/testing/onbox-acceptance-register.md`](../testing/onbox-acceptance-register.md).

## Out of scope

- Voice files in the backup (#485).
- Restoring the analysis cache. Two known limits follow: a book whose cast was not confirmed is analysed again, and a chapter with no readable text shows as not finished, as it does today.
- A backup of the whole library.
- Repairing books imported from older backups: import a new backup instead.

## Ship notes

Not shipped yet.
