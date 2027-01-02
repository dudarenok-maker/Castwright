---
status: active
issue: 4948
shipped: null
owner: null
---

# Assign a My voices card to a character

> Status: active
> Key files: `server/src/routes/voice-library.ts`, `server/src/routes/voices.ts`, `server/src/workspace/series-voice-group.ts` (new), `server/src/routes/assign-series-books.ts` (new), `server/src/routes/assign-series-all.ts` (new), `server/src/routes/qwen-voice.ts`, `src/store/assign-library-voice-flow.ts` (new), `src/modals/assign-library-voice.tsx` (new), `src/components/voices/my-voices-section.tsx`, `src/components/voices/voice-library-card.tsx`, `src/lib/api.ts`
> URL surface: `#/voices`, My voices
> OpenAPI ops: `POST /api/voice-library/{voiceUuid}/assign` (new optional request field, new optional response fields, new 409 codes)

Issue [#4948](https://github.com/dudarenok-maker/Castwright/issues/4948). Before this plan the Assign button on a My voices card did nothing.

## Benefit / Rationale

- **User:** a voice can be cast from its own card, in any book, without opening that book first. A character can change voice between books on purpose, for example as they age.
- **Technical:** the engine and the voice land in one locked `cast.json` write.
- **Architectural:** no second assign route. The existing one gets an opt-in stricter mode. A confirmed difference is the existing "Don't reuse" separation (#3992), and "all books" is the series rebaseline's group; neither gets a new field.

## Owner decisions (2026-12-26)

1. The picker asks for a book, then a character of that book.
2. A character on an engine that cannot play the voice can still be picked. Castwright offers to switch that one character to Qwen.
3. Castwright asks before it replaces a designed voice or another My voice.
4. A character sounds the same in every book of a series unless the user expressly decides otherwise. Assigning in one book makes them differ, so Castwright says so and asks. A confirmed difference then lasts: a later design or save in another book does not undo it.
5. When later books borrow the character's voice, the dialog says what happens to them: with "All books in the series" they follow a designed voice; with "Only this book" the linked characters keep the voice they have, which is first stored on their rows (plan 317); a cloned voice is never passed on.
6. The dialog also offers **all books in the series**, so that the character keeps one voice everywhere.

## Behaviour

| Situation | What happens |
|---|---|
| Card of a revoked voice, or a clone with no recording and no original | Assign is `aria-disabled`, with a hint, like Edit on a cloned card |
| Every other card (cloned, designed, imported) | Assign opens the picker |
| Book `not_analysed`, `analysing`, `cast_pending`, `unreadable`, `orphaned` | Listed, disabled, with a short reason |
| Nothing to confirm | Assigned at once |
| A voice would be replaced, the engine must change, or later books borrow the voice | One question that names each that applies |
| The same person has a different voice in another book of the series, or borrows this one | The same question asks for a choice, with the books named: **All books in the series** (first) or **Only this book**, which says that the character will sound different here |
| The slot of the engine the character renders on already holds this voice | Listed, disabled: "Already uses this voice" |
| A cloned voice that cannot be made ready on the engine it would use | The server's existing sentence, in the dialog |
| A designed or imported voice whose file is gone | Refused: the voice's file is missing |
| Picked book in another language than the voice, or the other engine not usable | Assigned; the server's existing warning is shown |
| Chapters already generated | Not touched. The Drift Report flags them. The dialog says that they keep the old voice until they are generated again |
| The books change between the question and an "All books" answer | Nothing is written. The dialog says so, shows the new list and asks again |
| The picked character's voice changes between the question and any answer | Nothing is written. The dialog says so, names the voice it holds now and asks again |
| A series book has a cast that cannot be read | Refused at the first question, naming the book: re-parse it, or delete it if a full backup of it was imported |
| While the server is being asked | The dialog stays open: Back, Cancel, Close, Escape and the backdrop do nothing, as in the other dialogs that write |
| A damaged `state.json` with no usable backup, in a folder the series uses | Refused, naming the folder relative to the library |

## The server contract

`POST /api/voice-library/{voiceUuid}/assign` gets an optional `confirm: { replace?: boolean, switchEngine?: boolean, series?: 'book' | 'all', seriesDigest?: string }`. Task 1 puts the whole contract into `openapi.yaml`.

- **Without `confirm`** nothing changes: the profile drawer and the Cast side panel keep today's answers and writes.
- **With `confirm`**:
  1. First inside `withBookOp`: `castIdentityBusyRefusal(bookId)` or a running cast design (409 `book_busy`). A `confirm` that is not an object answers 400.
  2. `routed` = `resolveCharacterEngine(row, engine of modelKey or the account default)`, as today. `needsSwitch` = `routed` is not a clone engine, or it is `coqui` and no Coqui slot would be written. `engine` = `qwen` when `needsSwitch`, else `routed`. For every provenance.
  3. Today's readiness checks and warnings, for `engine`. A block refuses before anything is asked. A designed or imported voice whose Qwen file is missing: 409 `voice_files_missing`.
  4. `row` = `normaliseCastCharacter` of the row after `withoutDeadSlots`. `hasVoice` = (the Qwen slot does not hold this uuid AND `resolveVoiceForCopy(row).kind !== 'none'`) OR (a Coqui slot will be written AND the Coqui slot holds another My voice).
  5. `seriesBooks`, one entry per other book of the series that holds the same person:
     `{ bookId, title, state, replaces, switchEngine, borrows }`. When several rows of a book match, the state is `differs` if any row differs, else `kept_different`, else the rest, and `borrows` is true if any row borrows. A book at the same series position as the picked one counts as not later.
     - `state`, the first that fits:
       1. `not_confirmed`: the cast is not confirmed;
       2. `other_language`: the book's language differs from the picked book's (`resolveBookLanguageForBookId`; `null` counts as another language);
       3. `kept_different`: the OTHER row keeps itself apart, also when both do. That is: its `declinedVoiceFrom` names the picked book, or its `declinedVoiceUuids` holds the picked row's uuid, or its own uuid is a "Don't reuse" one that is not the picked row's and is not in the picked row's `declinedVoiceUuids`;
       4. `same`: plays this voice already and is not apart from the picked row;
       5. `differs`: everything else, including a row that the picked row separated itself from.
     - `replaces`: `null`, `designed`, `my_voice` or `clone`: what "all" would replace. `null` when the row already plays this voice.
     - `switchEngine`: "all" would move that row to Qwen.
     - `borrows`: the row has no Qwen slot of its own and its link chain leads to the picked row.
  6. `needs`, each only while its answer is missing:
     - `replace`: `hasVoice`, or `series: 'all'` was sent and an entry it would write has `replaces`;
     - `switch_engine`: `needsSwitch`, or `series: 'all'` was sent and an entry it would write has `switchEngine`;
     - `series`: any entry is `differs` or `borrows`.
     Not empty: 409 `{ error, code: 'confirm_needed', needs, engine: routed, seriesBooks, seriesDigest }`; nothing is written.
     `seriesDigest` is two hashes, `<picked>.<list>`: of the voices the picked row holds, and of `seriesBooks` with the voices the matched rows hold. Every answer to a question sends it back. It is stale when the picked part no longer matches (any answer), or, for `series: 'all'`, when the list part does not match, or the digest is missing while there are other books to list. Then every answer counts as not given, `needs` is built again and, for a digest that no longer matches, `listChanged: true` is added. The answer also carries `picked: { hasVoice, switchEngine, overrideTtsVoices }`: the picked row alone, since `needs` also counts the books "all" would rewrite.
  7. The write: `row` with today's slots, plus `ttsEngine: engine` always, `voiceState` kept when `'locked'`, else `'tuned'`, and no `matchFactors`. The answer also carries `character`, the row as written.

Why `ttsEngine` and `voiceState` are always written: without the first, the Drift Report compares a chapter with its own old engine and a later change of the session engine silences the voice. Without the second, the stale-link clean-up of a re-analysis deletes a designed My voice from a `reused` row.

## The same person in another book

One helper, `series-voice-group.ts`, taken out of `voice-override-linked.ts` (`inGroup`, `declineApart`) with no change for the rebaseline. For Assign it answers `in`, `apart` or `no`:

- `notLinkedTo` in either direction: `no`, and this is tested before the shared key.
- "Don't reuse" in either direction, or a separated uuid (`declineApart`): `apart`.
- The same person by `samePerson` (`same-person.ts`, #6597), as for the rebaseline: a shared name or alias; joined through `matchedFrom`, directly or through a chain, in either direction, with retired ids resolved as `chainFollowers` does; or an equal `voiceLinkId(row, rows)` together with the same character id, a share made on purpose by both, or an own-voice mark left by a share with the picked row (plan 317, part 4): `in`. An equal link id alone: `no`.

`scanSeriesBooksStrict` finds the rows, in one walk over confirmed and unconfirmed books. A folder that cannot be listed or a cast that cannot be read gives a `scan_blind` 409, never an empty list. For an unreadable cast the refusal names the book, at the first question too, and says to re-parse it, or to delete it if a full backup of it was imported: a damaged file does not heal by itself. A `state.json` that does not parse, with no usable backup, says nothing about its series, so its folder decides: in an author and series folder that the series uses (the picked book's, the one its names give, or any matched member's) the request is refused (409, the folder relative to the library); anywhere else it is passed over. Only Assign uses this walk. A row is `apart` only once it matches as the same person. The answer is decided again on the fresh rows inside the locks.

## Only this book (`series: 'book'`)

The picked row is separated, in the same write as step 7:

- a fresh `voiceUuid`, recorded with `recordSeparatedVoice(uuid)` (no second argument: only the empty record means "Don't reuse") before the cast write and forgotten again if that write fails. The My voice slots name the library voice, so no voice file is copied;
- the old `voiceUuid` goes into `declinedVoiceUuids`, and into `declinedVoiceFrom` goes the book of every `differs` entry that does not borrow from this row and is not later in the series (lower, equal or unknown position), through `withDeclineMark`. `voiceState` is set after `withDeclineMark`, which can write `generated`. Later books are kept apart by the separated uuid alone: a mark on one would split the voice again at its next design, so the character could not keep the new voice from here on;
- the row has a voice of its own (`withOwnVoice`, #6283): a `sharedVoiceId` becomes `ownVoiceId`.

These fields already survive saves, re-analysis and reparse.

**The separation must hold for every series voice write (Task 2).** Today a row with a library slot is exempt from it, and a clone in one book blocks a design in the others:

- `applyOverrideToCastFiles` and its clone scans get an origin `{ bookDir, characterId }` from the design jobs, the drawer's Save and the pick. Rows apart from the origin are skipped by the write and by the scans, for every engine and for a clear, and by the first-design share and the series uuid mint in `qwen-voice.ts`. A write does not read the origin row's own decline mark: a row is apart when it declined the origin, or one of the two voices is a recorded "Don't reuse" uuid that the other is not on. A row with no Qwen slot whose link chain leads to a row that is apart from the origin counts as apart too; the chain stops at the origin. From an origin that is separated, rows that moved with it still follow.
- The same rule applies to the checks that run before the write: `single-design.ts`; the three in `cast-design.ts` (the batched `findClonedVoiceIdsAmongMatches` cannot take one origin, so a character it flags is checked again with `hasClonedSlotAmongMatches` and its own origin); both in the override route of `voices.ts`; `seriesClonedOnRowsVoice` and its callers in `qwen-voice.ts`. The badge in `book-state.ts` stays as it is.
- For the override route the origin is the row of the request's `bookId` whose `voiceLinkId` equals the request's voice id (scope `book`: whose `id` equals it), whatever the scope.
- When `applyOverrideToCastFiles` replaces a My voice slot with a `qwen-<uuid>` name, it writes that uuid as the row's `voiceUuid` in the same write (a name that is the row's own `voiceId` key removes `voiceUuid` instead). Without it the row plays a missing or an old file. The exception is a `qwen-<uuid>` name that names a My voices entry (the drawer's Save, #6456): the row takes the entry's slot and never its uuid as `voiceUuid`, because a later design would write the entry's file. Such a Save also leaves another book's row on a different My voice as it was, and a row on a different My voice with no uuid of its own (same book, or a request without `bookId`) too. When the row left that way is the row the Save was made on (an out-of-date drawer), the route answers 404, which the drawer reports.
- `hydrateCharacterVoice` (done by #6304, PR #6318): a row that takes a Qwen slot from its source also takes the source's `voiceUuid`, over a leftover one of its own, unless that slot is a library slot. A uuid that names a voice designed for the row itself is not a leftover and stands. When the source has no `voiceUuid`, a leftover one is dropped only if both rows are on the same voice id. Otherwise a later book that borrows the voice goes back to the old one at the next design.
- `persistEmotionVariant` skips rows apart from the origin, and every other row whose Qwen slot is a My voice. A variant on a row whose Qwen slot is a My voice is refused with a sentence, as for clones: it would make a slot whose file does not exist.
- A linked row with no Qwen slot speaks through its link (#6821). An emotion for it is made from the linked voice, and the row stores that voice just before the emotion lands (it keeps it if the landing then fails); it is refused when that is a My voice. It is also refused, before the render and again after it, in two cases. One: her slot, or her uuid while she has no slot, names a missing file. The render plays the linked voice meanwhile, but storing that would replace her own voice for good. A uuid that is only left over cannot be told from a voice she has not saved yet, so it is refused too. Two: the link gives no voice (the linked book is gone, unreadable or without a `cast.json`, or its character has no voice): the emotion's slot would count before the link once that has a voice again. Two such rows play a voice of their own that stays, and are not refused: one on its Coqui voice from My voices, and one with a Qwen pick in the old single format whose linked book or character is gone. On another key than its source's, a row takes only the source's `variants` that have a file under its own key (`withEmotionsOnKey`, in `hydrateCharacterVoice`, which the analysis's series link uses too): a copied book has them, a new voice does not. `persistEmotionVariant` gives a linked row without a slot none when the emotion is another character's: it gets the emotion through the link.
- A My voice slot that a cast save copied from the linked source takes no variant either (#6867). Until then it did, but the variant was saved under the row's own key while the render asks for `qwen-<libraryUuid>__<emotion>`, so it never played, and it was made from an old designed voice when the source still had one. The refusal is the one a linked row without a slot already got (#6821).
- The drawer's variant controls, the "Needs variants" chip and the bulk run leave out a row on a My voice, also when a link gave it to the row (#6867). For a row that has some saved from before, the drawer shows the same explanation and only those emotions, which can be removed; it offers no design.
- **Defect fixed with it:** the drawer's Save sends the name of the slot it already has (`qwen-<libraryUuid>`), and the write strips `libraryUuid` and `provenance` from a designed slot, so the character falls back to its old voice. Both are kept when the name written is the slot's own `qwen-<libraryUuid>`.
- A write that reaches only one book (a standalone or unconfirmed book, scope `book`) reads only that book here, so a folder that cannot be listed elsewhere does not stop it. A design is still refused then by #6429's own scan for rows that left the voice.
- A write with no origin behaves as today. On the override route that is only a request without `bookId`.

## All books in the series (`series: 'all'`)

The picked row and every `seriesBooks` entry with `state: 'differs'` get the voice. This is also the way back from a confirmed difference on the picked row: with another voice from the dialog, which disables a row that already uses this one, or with the same voice through the API.

- **Written on each row:** step 7, with its own `engine`; and one link id, one `voiceUuid`, and `sharedVoiceId` by the rule of #6310's rebaseline, so that a later design reaches every row. The link id is the picked row's `voiceLinkId`, or the own id of the topmost character of its link chain when a row outside the group has that link id (`seriesGroupKey`, #6597). The one `voiceUuid` is the picked row's, or a fresh one when it has none, is separated, names a My voices entry, is on a row that only borrows its link, with a slot or without, or names a file that a row left alone renders (#6597). On a fresh uuid, a `same` row that keeps a designed Qwen slot gets a copy of its file.
- **On every row written** `declinedVoiceFrom` and `declinedVoiceUuids` lose the picked book and voice and the books and voices of the rows written. Links stay.
- **Left alone:** `kept_different`, `not_confirmed`, `other_language`, for clones too. The dialog names them before the user confirms. `same` rows get the shared ids only. In the picked book only the picked row is written; when another row there is on the same voice, the dialog names it and says it keeps that voice instead of promising one voice everywhere.
- **Locks:** `library-voice`, `withBookOps` over all the books, `withCastLocks` over all of them. The set is planned lock-free and decided again inside; a set that changed fails with a retry sentence, and a planned book that is gone is named.
- **Refused as a whole, naming the book:** a book with a running analysis or design, a cast that cannot be read, a repaired book not read yet (`refuseUnreadRepairedBooks` for every id), a book folder with no id, a clone that cannot be made ready on the engine of a row to be written.
- **A failed write** restores the casts already written, as `separateVoiceLocked` and `rollBack` in `qwen-voice.ts` do. If a restore fails too, the error names the books that were left changed.
- The answer adds `books: [{ bookId, title, outcome }]`: `assigned` got the voice, `unchanged` had it (`same`), `follows` is not written but borrows the voice from the picked row, `left_alone` the rest. With `series: 'book'` no `books` is sent: the later books' followers have their present voice stored before the picked row is written, and the answer names them in `followers.kept` (plan 317).

## The browser

- `realAssignLibraryVoice` keeps the message of a 409 and adds `code`, `needs`, `engine`, `seriesBooks` to the error. Any other refusal shows the server's sentence.
- `assignLibraryVoiceFlow({ entry, bookId, characterId, confirm })` sends `modelKey: ui.ttsModelKey`, read when Assign is pressed, and always sends `confirm` (`{}` when there is no answer yet), so the card never writes unasked. It saves queued cast changes first when this tab holds a book, and returns `done` (with the warning), `confirm` (with the server's fields) or `failed` (with a message). On success it refreshes the library; if the tab still holds a book that was written it also mirrors that row with `mirrorCopiedVoice`, marks generated chapters stale and refreshes the voice cards, with the helpers of `src/store/assign-voice-shared.ts`. A held book that is not the picked one is read again with `api.getBookState` when `books` names it: the rows written for `assigned` and `unchanged` (a stale mark only for a row whose engine or slots changed, so none for `unchanged` or for an already-same row beside a differing one), the linked rows whose voice now reads differently for `follows`. It never saves the row itself.
- The question is one step: the facts, the choice when `series` is asked, and one confirm button that sends every answer at once, with the question's `seriesDigest`. What it says of the picked character comes from `picked`. While the server is being asked, the button, or the pressed character row, reads "Assigning…". With "all" chosen it lists the voices that would be replaced per book, clones by name (read from that book's cast; otherwise "a cloned voice"), and the books left alone. A book that borrows the voice is named in the borrow warning only, never as left alone. With "All books" it follows the new voice; with "Only this book" it keeps the voice it has (plan 317).
- The dialog re-reads the book library when it opens and shows loading, failed and empty states. It reads the chosen book's cast with `api.getBookState` and handles `null` and a failed read. The labels in the list are hints; the server decides.
- On `listChanged` the dialog shows the server's sentence and asks again from the start.
- The mock writes `MOCK_BOOK_STATES`, as `mockCopyVoice` does, and answers `confirm_needed`, `character` and `books`. It has no borrowing rows and no damaged files.

## Invariants to preserve

1. A call without `confirm` answers and writes exactly as before.
2. Nothing is written when the server asks or refuses.
3. The engine and the voice are written together or not at all. "Only this book" changes one cast file. "All books" changes every planned one or none, or the error names what was left changed.
4. No series-wide voice write crosses a separation, in either direction, and a separated row never blocks one.
5. No write reaches the library voice's own file.
6. An answer for a book that this tab no longer holds changes nothing on screen. The dialog cannot be closed or moved to another book from its own controls while the call runs; if the screen goes away anyway, the answer changes nothing in it.
7. Every control is at least 44 px on touch; the dialog fills the screen on phones.

## Tasks

1. Server: the contract in `openapi.yaml` and the types; `confirm` with `replace` and `switchEngine`; the write.
2. Server: the shared group helper, taken out with no change for the rebaseline, with the decliner uuids read once before the walk; a separation holds for every series voice write; the Save, variant and uuid defects.
3. Server: `seriesBooks` and `series: 'book'`, on that helper.
4. Server: `series: 'all'`.
5. Browser: api types, mock, `assignLibraryVoiceFlow`.
6. Browser: the dialog, the button, the hint.
7. E2e at the three viewports, wiki, help topic, release notes, `INDEX.md`, on-box register row.

## Not in scope

- Unassigning from the card, and several characters at once.
- The quality tier (0.6B/1.7B) of a separated row: it still follows the series, as today.

## Test plan

### Automated coverage

- Server, through the real routes and a temporary workspace: `voice-library.test.ts` (the contract, "only this book", "all books"), `voices.test.ts`, `qwen-voice.test.ts`, `single-design` and `cast-design` tests and `voices.series-separation.test.ts` (the separation).
- Browser: `assign-library-voice-flow.test.ts`, the dialog's and `my-voices-section`'s tests, and the mock's tests.
- E2e: `e2e/responsive/my-voices-assign.spec.ts` at the phone, tablet and desktop viewports: a character with no voice, a Kokoro character switched with the question, "Only this book" and "All books" checked in the Cast views, and a disabled book with its reason.

### Manual acceptance walkthrough

On the box, row A155 of the on-box register: a Kokoro character is switched to Qwen from a card and a chapter is rendered in the new voice; in a two-book series, "Only this book" followed by a new design in the other book leaves the first book's voice as it was.

## Ship notes

Not shipped yet.
