---
status: active
issue: 6243
---

# Assign gives the character its own copy of the voice (#6243)

Plan: [310](../../features/310-assign-copies-voice.md).

## Problem

On the Cast page, tapping **Assign** or dragging a voice card onto a character runs `applyVoiceToCharacter()` in `src/views/cast.tsx`. It writes `voiceId`, `voiceState`, `attributes` and a `matchedFrom` that holds only a book title. It writes no voice.

- The status pill trusts `voiceId`, so it says "Designed".
- The render needs an own Qwen slot, or a `matchedFrom` with a book id and a character id. It finds neither, and stops on the Kokoro fallback question.
- The borrowed `voiceId` is also harmful. A design matches rows by `voiceId ?? id`, so designing a voice for such a row writes to the character it was borrowed from. In a test, a design for Bob changed the narrator's row in every case tried: standalone and series, with and without a `voiceUuid` on the narrator.

## Intent

Owner decision, final: **copy**. The character gets its own copy of the voice. Later changes on either side stay separate. The pill and the render agree.

## Decisions

1. **Old rows are made safe first, then the pill changes.** "Needs voice" is also the list that "Design full cast" and the check before Generate work from. So a design now drops a borrowed link from the row before it does anything else. There is no migration: a row is repaired when it is designed or assigned again.
2. **One server route does the copy, all or nothing.** The browser mirrors the returned row through a reducer that is not saved.
3. **The file copy is shared.** `mintVoiceCopy` in `qwen-voice.ts` uses the existing copy, remove and separated-voice helpers. `separateVoiceLocked` is not changed.
4. **Cards say who owns the voice.** A card merges every row with the same `voiceId`, so its name and book can come from a row that only borrowed the id. `GET /api/voices` adds an optional `voiceOwner { bookId, characterId, character }`: a row that has a Qwen voice. The row that holds the voice comes first, then a row with a full link to it (one with the slot saved before one that takes it from its link), then a row that borrowed the id.
5. **Cloned voices are refused, not routed.** "My voices" already assigns them through the consent route, and the refusal names that place. A linked copy of a clone, or a link that ends in one, counts as a clone.
6. **A check that cannot finish refuses with 503.** This holds for the source and for the target. "Cloned", "could not be read" and "no voice" are three different answers.
7. **A target that uses a cloned voice is refused too.** The profile has "Remove voice" for that.
8. **A target with its own designed voice asks first,** a designed library voice on Coqui included. The server decides (`voice_exists`), so a stale page cannot replace a voice without the question.
9. **A voice in the wrong language is refused** in exactly the cases where the render would drop it: the target's book is not English, and the voice's file does not record that book's language.
10. **Emotion variants are copied** if they are still current for the source's base voice. Stale ones may be copied on disk, but the row does not name them, and the sweep at server start removes them.
11. **Replaced by #6259.** Between preset voices, Assign pins exactly the voice named on the card, for that row only: it writes that engine's slot on the target and moves the target to that engine. A cloned card, a card from My voices, a card whose engine the book's language cannot use and a target that uses a cloned voice are refused, with nothing written. A target that already speaks that voice is not written either.
12. **The copy is a different person.** See "The copied row".
13. **An analysis in progress refuses the copy** with the usual `book_busy` answer. A locked row can be assigned, as today, and stays locked.

## Borrowed links

A row **borrows** its link when it has no `matchedFrom.bookId`, its `voiceId` is there and is not its own id, and either

- it has a `matchedFrom` (title only), or
- its `voiceId` is another row's id in the same book, or
- another row of the same book has the same `voiceId`, and that row has a full link, or has a Qwen slot where this one has none, or has a slot and a `voiceUuid` where this one has only a slot.

The server (`borrowed-voice-link.ts`) and the browser (`voice-status.ts`) hold the same rule, and the same table of cases tests both.

A row with a full link never borrows, and neither does the character the id belongs to. A row whose `voiceId` is its own id has nothing of another character's, whatever its `matchedFrom` says; Assign still removes a `matchedFrom` that names no book from it. Dropping the link removes `voiceId`, `matchedFrom` and `matchFactors`. Before a design it is dropped under the cast lock, ahead of the clone checks and the uuid step, because those match by `voiceId` too:

| Row | What the design does first |
|---|---|
| No Qwen slot | Drops the link, and the `voiceUuid`: an older design can have put the source's uuid there |
| Slot and `voiceUuid` | Drops the link. Its voice file is named by the uuid, so it keeps its voice |
| Slot, no `voiceUuid` | Copies the voice file named by the borrowed `voiceId`, variants included, to a new `voiceUuid`, then drops the link. If there is no such file, drops the slot too: the row has no voice |

Nothing done to one character reaches another through a borrowed link:

- A write by voice id (a designed voice, a preset pick, Auto, an emotion variant, a new `voiceUuid`) passes over every borrowing row, in every book: the override, Auto, the quality tier, and the check that refuses a write because of a cloned voice.
- A borrowing row is written by its own id only, and only when the caller names its book: scope `book` on `PUT /api/voices/{voiceId}/override` and on `POST /api/books/{bookId}/cast/tier`, where the id is a character id and exactly that row is written. Its own id is not safe anywhere else, because another book can have a character with the same id (`narrator`). A designed voice lands on it only under a name the row renders from or already has.
- The series rebaseline groups a borrowing row under its own id, not the borrowed one, so it is not written with its source, nor its source with it. A name or alias match still groups it. A borrowing row the rebaseline writes loses the link, and its `voiceUuid` when it has no slot of its own. The Rebaseline window groups rows the same way.
- The profile's Save and preset picker, and the quality tier on the Cast page and at the start of a render, write a borrowing row in its own book and nowhere else.
- A later book that links to a borrowing row takes the row's own id, not the borrowed one, and no `voiceUuid` when the row has no slot. A row that renders from the file under the borrowed id keeps it, because only that id names its voice. The linker also stops reading a borrowed id as proof of who a row is.
- A design of the source used to write its slot onto a borrowing row, without the uuid. If that row still has a file under `voiceId`, it renders from it and keeps the slot. If not, opening the book leaves the slot out, so the row reads "Needs voice" and "Design full cast" takes it. A render leaves it out too, so the question about a fallback voice names that row. Neither changes `cast.json`, but the page's next save of the cast then removes the dead slot, which is accepted: there is no voice behind it.
- A voice file counts as gone only when it is not found in a folder that opens. While the folder of the voices is missing (a drive that is not mounted yet), no slot is left out.

The profile drawer has the same problem in the browser: it starts from the card's voice and saves it to the row. It now uses the card's voice only for a row that really has it, and saves a new design under the row's own id.

`mintBookVoiceUuid` also skips rows that already have a `voiceUuid`, as the series version does.

## Behaviour

"Effective engine" is the target's own `ttsEngine`, or else the project engine. The first matching row wins.

| Effective engine | Project engine | Source card | Target | Result |
|---|---|---|---|---|
| preset | preset | any | any | The voice named on the card is pinned on this row and the row moves to that engine; a cloned card, a card from My voices or a target with a cloned voice is refused (#6259) |
| either is Qwen | either is Qwen | cloned, in the slot of either engine | any | Refused; nothing written |
| either is Qwen | either is Qwen | has `voiceOwner` | uses a cloned voice | Refused |
| either is Qwen | either is Qwen | has `voiceOwner` | is that character, or is properly linked to that voice | Nothing changes |
| either is Qwen | either is Qwen | has `voiceOwner` | designed for another language than the book | Refused |
| either is Qwen | either is Qwen | has `voiceOwner` | own designed voice | Asks; copied on yes |
| either is Qwen | either is Qwen | has `voiceOwner` | no designed voice | Copied; target set to Qwen |
| Qwen | any | no `voiceOwner` | any | "No designed voice yet"; nothing written |
| preset (pinned) | Qwen | no `voiceOwner` | any | The card's preset voice for the target's engine is pinned on this row, with the same refusals; a card with no such voice writes nothing (#6259) |

Presets are Kokoro, Coqui and Gemini. A target pinned to a preset engine on a Qwen project moves to Qwen when it gets a copy: the user picked a Qwen voice for it. One copy runs at a time. A second Assign meanwhile shows "Still assigning the last voice. Try again in a moment." and does nothing.

## Route

`POST /api/books/{bookId}/cast/{characterId}/copy-voice`

Body: `{ sourceBookId: string, sourceCharacterId: string, replace?: boolean }`. Answer: `200 { copied: boolean, character: Character }`. `copied: false` means the target already uses that voice through a full link. A target that shares the file without a full link gets its own copy, with no question: it loses nothing, and a variant only it lists comes along.

| Status, code | When. Nothing is changed by any of these |
|---|---|
| 400 | A field is missing, or source and target are the same character |
| 404 | A book, the target or the source is gone |
| 409 `book_busy` | An analysis holds the target book |
| 409 `book_repaired_reload` | Existing gate, for either book |
| 409 `cloned_voice` | The source is a cloned voice, a linked copy of one, or linked to one |
| 409 `target_cloned` | The target itself uses a cloned voice |
| 409 `no_voice` | The source has no designed voice |
| 409 `wrong_language` | The render of the target's book would drop this voice |
| 409 `voice_exists` | The target has its own voice and `replace` is not true |
| 409 `voice_files_missing` | The source row names a voice but its `.pt` file is gone |
| 503 | A cast, a linked book or a library entry could not be read |
| 500 | The voice is being saved at that moment, a disk error, or a lock timeout. The sentence has no path in it |

If the write of `cast.json` fails, the new files are removed again. That removal is best effort: a file that is locked at that moment stays on disk, and no row names it.

## The copied row

- New `voiceUuid`. Qwen slot `{ name: 'qwen-<uuid>', variants? }`, with no `libraryUuid` and no provenance. Slots of other engines stay.
- `ttsEngine: 'qwen'`. `voiceState` stays `locked` if it was, else `tuned`.
- `voiceStyle` comes from the source. If the source has none, the target's old one is deleted: it describes another voice. The target's `attributes` stay: they describe the person.
- **Borrowed link:** removed, also on a row that has "Don't reuse" marks. The marks stay. The row then has its own card on the Voices page, and series memory, dedup and the linker see no shared identity.
- **Real series link** (same person in an earlier book): the row takes the "Don't reuse" mark for that book and keeps its `voiceId`.
- An analysis does not link the row again: it links only rows that are new in its plan.
- The new uuid is recorded as separated, so a first design or a series rebaseline never spreads it.
- `voiceUuid` and the Qwen slot are already protected from a stale autosave by `preserve-cast-voices.ts`.

## Pill and label

A row has a designed voice when it has an own Qwen slot, or when it has a full link and its card has a `voiceOwner` or a Qwen slot that is not a clone (the render follows no link to a clone). `voiceId` alone no longer counts, and neither does the card's `ttsVoice.name`, which comes from the first row scanned.

The Qwen states are used when the row renders in Qwen: its effective engine is Qwen, or it has **no engine of its own** and a full link to a designed voice. The second case matters: the render gives such a row the engine of its source, on a preset project too. A character pinned to a preset gets the preset states. See "Known limits" for a source that is itself pinned to a preset.

## Chapters already rendered

Existing mechanisms only. The page marks the character stale (`setStaleAudio`), as a voice change in the profile does. Later, the server's drift poll sees a different voice on the rendered lines.

## Known limits, not changed here

- If one book lists the same person as two rows, a series rebaseline gives both the first row's `voiceId`, and since #6283 marks the second so that it shares the voice (see plan 310, "Shared voice (#6283)"). A row given a voice of its own leaves the share, but a design through it can still write over the shared voice file; that is #6392.
- **Rows that share a voice file.** Two rows of one book can hold the same slot and uuid from before this change. Such a row has a voice and is not in "Design full cast", but a new design on either side still changes both, as today. Assigning the voice again gives the row its own copy.
- **A source from before `voiceUuid`.** The source has a slot and no uuid, and an old Assign gave its `voiceId` to a row that later got a voice and a uuid of its own. If no row has that `voiceId` as its id, nothing in the rows says which one borrowed it, and the source is taken for the borrower. Its voice is kept: a design first copies its file to a uuid of its own.
- **Names on a shared card.** A borrowing row still finds the source's card, so a label that comes from the card (its name, "Sampled", "Generated") can be the source's until the row is designed or assigned again.
- **Rows already linked in a later book.** A row with a full link that took a borrowed `voiceId` before this change keeps it, and still follows that voice id.
- **A render that no queue entry started** asks nothing, so a row whose voice file is gone gets the fallback voice, like any row without a voice.
- **Stale pages.** Any page that still holds the old cast can save `ttsEngine`, `voiceId` and `matchedFrom` back. "Don't reuse" has the same gap. The voice itself is protected, and the next design or Assign drops the link again. A design that runs at that moment fails and must be started again.
- **A link to a character pinned to a preset.** If that character also has a Qwen voice, the linked row renders in the preset while its pill shows the Qwen state. The page cannot see the source's engine.
- **A linked copy of a clone** is not marked as a clone in what the page receives, so its pill can say "Designed". The server still refuses to copy it.
- **Series rebaseline.** It gives characters a shared voice without a link that names a book. Assigning such a character that same voice makes a separate copy.
- **Later books.** A row in a later book that has a full link to the target and no voice of its own follows the target's new voice: it takes the slot and the `voiceUuid` that names its file. A row that already has a `voiceUuid` keeps it, so a linked row with a uuid and no slot still asks for the file of its own uuid.
- **"Don't reuse"** on another book can later move rows that stayed on the target's old voice. It (`separateVoiceLocked`) also takes along a borrowing row that renders from the same file.
- A target with a real link keeps `voiceId`, so it stays on the earlier book's card.
- Replaced base voice files stay on disk, and nothing in Castwright brings them back.
