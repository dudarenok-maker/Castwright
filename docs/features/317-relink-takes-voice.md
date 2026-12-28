---
status: draft
shipped: null
owner: dudarenok-maker
issue: 6391
---

# 317 — A linked character takes the voice of the one she is linked to

> Status: draft (design only)
> Key files: `server/src/workspace/voice-uuid-fork.ts`, `server/src/workspace/linked-voice.ts` (new), `server/src/workspace/voice-follow.ts` (new), `server/src/routes/cast-link-prior.ts`, `cast-copy-voice.ts`, `voices.ts`, `voice-library.ts`, `book-state.ts`, `src/modals/profile-drawer.tsx`, `src/store/cast-slice.ts`
> URL surface: the cast page and the character drawer
> OpenAPI ops: `POST /api/books/{bookId}/cast/link-prior`, `POST .../cast/{characterId}/copy-voice`, `PUT /api/voices/{voiceId}/override`, `POST` and `DELETE /api/voice-library/{voiceUuid}/assign`, the two merge routes
> Issues: #6391, #6591. Builds on plans 310 and 312, and on #6429 and #6585.

## Benefit / Rationale

- **User:** linking Wren to another character gives her that character's voice, whole. The Wren linked to her in a later book changes too. A voice she was meant to keep is never written over.
- **Technical:** the server knows which voice values came through a link. Today it guesses.
- **Architectural:** a voice is protected in one place, at the moment its file is about to be overwritten.

## Words used here

| Word | Meaning |
|---|---|
| **X** | The row the user changes. |
| **Y**, a follower | A row in another book whose `matchedFrom` names X, or names another follower of X (**Y2**). |
| **Z** | Another character on the same voice file, with no link to X. |
| **K** | The voice file X leaves. |
| **lent value** | A voice value on a row that came through the row's link. |
| **own value** | Any other voice value on a row. |

## Owner decisions

1. A character linked by hand to someone else takes the new voice completely. A voice the user designed or picked for her stays hers. *(2026-12-26)*
2. A follower moves along when X changes voice by relink, copy or clear, **by picking a ready-made voice, or by assigning or removing a My voice**. Exceptions: "Only this book", and a voice chosen for the follower in her book. Those keep the current voice, and nobody else can overwrite it. *(2026-12-28)*
3. In books saved before this change, a designed voice file **identical** to the linked character's counts as "came from the link". A designed voice that differs always stays hers. So an old follower on the identical file moves along as well. *(2026-12-28)*
4. When a change would leave a designed voice with no character using it, the app **asks first**. It says that no other character uses the voice and how many books will change. Nothing changes until the user confirms. *(2026-12-28)*
5. Characters sound the same across the series unless the user decides otherwise. Two linked rows on one file change together unless marked "Don't reuse". Nothing changes in an unconfirmed book until its cast is confirmed.
6. A lost voice is the worst outcome. A split can be repaired.

They replace two older rules pinned in `cast-decline-voice-link.test.ts:921-990` ("a re-point moves only the re-pointed row", "a re-point always takes the target's voice, even over a designed one").

## What happens today

Main `490973940`. "Probe": run through the real routes in a throwaway test with a fake voice engine (deleted since).

| Case | Today | Checked |
|---|---|---|
| Wren in Three is linked to Wren in One, saved, then linked to Bob in Two | Keeps Wren's Qwen file, Kokoro voice, engine and persona; only `voiceId` becomes Bob's | Probe |
| X leaves K in any way (another voice, a My voice, Auto, row gone, cast gone, book deleted); then Z is designed | Y and Y2 play Z's new voice | Probe, 7 ways |
| Y was left behind on K and is designed herself | Z gets Y's new voice | Probe |
| Y was left behind; Z gets a new emotion version | Y's emotion version is overwritten | Probe |
| X copies a voice; Y's book is saved again | Y stays on the old voice | Probe |
| Drawer, Wren linked and with a voice of her own: a pick or Auto | The request has no `scope` and names a voice id (`profile-drawer.tsx:1745-1772`), so every confirmed book with that id is written (`voices.ts:924`) | Read |
| #6591: pick Kokoro, then the lent My voice again | The slot loses `libraryUuid` | Probe |

The cause of the first row: a cast save copies the linked voice onto the row (`denormaliseCastReusedVoices`, `book-state.ts:231`), and nothing says it was a copy.

## Design

Three parts. Each has one job.

| Part | Question it answers | Where |
|---|---|---|
| 1. Protection | "This file is about to be overwritten. Who must not hear that?" | `planVoiceGroups` |
| 2. The mark | "Is this value hers, or did it come through the link?" | `linked-voice.ts` |
| 3. The follow step | "X has another voice now. Who changes with her?" | `voice-follow.ts` |

A failure in part 3 only leaves a follower on her old voice. Part 1 keeps that voice safe. So part 3 needs no transaction across books and no copies.

### 1. Protection, at the moment of overwriting

Before a design, a Keep or an emotion version writes file K, #6429 already moves some rows off K onto a copy (`moveOwnGroup`, `moveOwnVoiceHolders`, `planVoiceGroups`). It knows one kind of row: one with an own-voice mark. This plan adds a second kind.

**A row was left behind** when it is linked, has a Qwen slot on K, and the character it is linked to is **not on K any more**. Walk up `matchedFrom` (through the id history). A linked row with no slot of her own is passed through. The first row with a slot decides. No such row, a missing row, a missing book or a loop: left behind.

A left-behind row is treated like a row with an own-voice mark:

- She and the rows that follow her on K are one group.
- Z writes K: the group moves to one copy first. She sounds as before.
- She writes K herself: the group moves off K first, if anybody else is on it. Z sounds as before.

A row whose linked character is still on K changes together with her, as decision 5 says.

**One exception: a row that shares K on purpose.** Her `sharedVoiceId` equals her `voiceId`, and the character with that id has a slot on K. She changes together with that character (#6283), even if she also has a link to somebody on another file. Without this exception six existing tests fail. The character with that id must really be on K: when X, Y and Y2 were once re-voiced together and X then leaves, Y and Y2 still carry the mark, and they were left behind.

**This covers every way X can leave or vanish**, because it looks at where X is now, not at how she left. No route that moves X has to do anything for Y's safety.

Two more changes in the same place:

- **A group of one.** `planVoiceGroups` gives up on a writer who is alone in her group, because `readRowForDesign` moves such a row when its link is only borrowed. It does not move a left-behind row, nor one whose own-voice mark names her own id. Those must count as a group.
- **A link that is removed.** A row with no link is not "left behind". Where a link is removed and the voice stays (cast save, `clearStaleLink`), set the own-voice mark: `voiceId = voiceId ?? id`, `ownVoiceId = voiceId`. One function, `dropLink(row)`, does it and deletes `linkedVoice`, so the mark cannot come back to life with a later link.

Moved members keep their lent values lent (`carryLent`, part 2). Unreadable books: the existing refusal at design time stays (`refuseIfSeriesUnreadable`, `refuseIfHolderUnmovable`). X can therefore always leave K, also when a series book cannot be read.

`copiedFor` and `groupRoot` stay: they find a group move that stopped half way.

**Prototype.** About 30 lines in `planVoiceGroups` and two conditions in `moveVoiceGroup`, with the group of one and the exception for `sharedVoiceId`. Run against 23 cases through the real design route: 22 pass, and the last one needs only the mark that `dropLink` writes (the same case with that mark passes). On main 15 of the first 21 fail. The existing tests of `own-voice-write-paths`, `voice-uuid-fork`, `cast-decline-voice-link` and `qwen-voice` all pass with it (1095). It is not committed; the cases are listed under task 1.

### 2. The mark

A field on a row in `cast.json`, written only by the server:

```ts
linkedVoice?: {
  from: { bookId: string; characterId: string };
  voiceUuid?: string;
  ttsEngine?: TtsEngine;
  voiceStyle?: string;
  slots?: Partial<Record<TtsEngine, { name?: string; libraryUuid?: string }>>;
}
```

**A value is lent** when `from` names the row's present link and the value on the row equals the value in the mark. Each engine, the engine choice and the persona are judged one by one: Wren can have a Kokoro voice of her own and a lent Qwen voice. The uuid goes with the Qwen slot. Emotion versions are not compared.

| On disk | Means |
|---|---|
| no `linkedVoice` | saved before this change, or not linked |
| a value that equals the mark | lent |
| a value that differs from the mark, or is not in it | her own |

A writer that forgets the mark makes a value her own. That is the safe side: she keeps the voice.

| Function in `linked-voice.ts` | Does |
|---|---|
| `lentOf(row)` | which values are lent |
| `takeFromLink(row, voice, from)` | replaces lent values and fills gaps from `voice`, writes the mark. Own values stay |
| `carryLent(before, next)` | what was lent on `before` and has another value on `next` stays lent |
| `ownValue(row, engine)` | this value is hers: takes it out of the mark |
| `oldLent(row, source)` | an unmarked row on the identical designed file as `source` (decision 3): everything on it that equals `source` is lent |
| `dropLink(row)` | see part 1 |

**`oldLent`** needs both rows on the same file (`qwenStorageKey`), both with a Qwen slot. It is false for a locked row and for a row with an own-voice mark. When the file proves the copy, equal Kokoro and Coqui slots, engine and persona are lent too: one save copied them together. Without that, an old Wren linked to Bob would get Bob's file and still speak with Wren's Kokoro voice. Equal presets or equal My voices alone prove nothing; they stay hers.

**What makes a value her own:** a pick, a copy or an assignment made on her; a design in an unconfirmed book; a cast save of a locked row. **What does not:** `tuned` (every Save sets it); writing back the value she already has; a design on a lent voice in a confirmed book, which writes the shared file and changes both characters; a persona the app generated (`writeVoiceStylePersona`, `cast-design.ts:225`), which is recorded as lent.

**`ownVoiceId` keeps its meaning and its place.** The keep step (part 3) and `dropLink` set it. `takeFromLink` deletes it, and an outdated `sharedVoiceId`, when the Qwen voice is replaced. Her `voiceId` is always the link id of the character she is linked to, as today. Which row a request writes never depends on it (part 4).

**Where the field has to survive:**

| Place | Rule |
|---|---|
| Cast PUT | Taken from disk, never from the client (as `sharedVoiceId`, `preserve-cast-voices.ts`). A stale tab cannot forge it |
| Re-analysis, reparse | Add to `PRESERVED_VOICE_FIELDS` (`merge-analysis-cast.ts:17`) |
| Analyzer | Add to `characterSchema` and to the `.omit(...)` in `handoff/schemas.ts:341`, so a model is never asked for it |
| OpenAPI, browser | Read-only field; kept when an answer is merged into a row (`cast-slice.ts:11-69`, and the server's list at `preserve-cast-voices.ts:173`) |
| Merged or renamed id | `from` and `matchedFrom` keep the old id together, so they still match. The character is found through the id history |
| Restored or copied book | Travels inside `cast.json`. A copy of a book gets new uuids (plan 316), so those values are hers |

**A guard test**, in the style of `cast-lock.guard.test.ts`, counts per file the writes of `voiceUuid`, `overrideTtsVoices`, `ttsEngine`, `voiceStyle` and `matchedFrom` in `server/src`. A new one fails until it goes through `linked-voice.ts` or is listed.

### 3. The follow step

```ts
/** After X's own write has landed. `before` / `after`: her row around that write. */
followChange(p: { bookId; characterId; before: Row; after: Row }): Promise<{ moved: BookRef[]; failed: BookRef[] }>
/** "Only this book": before X's write. Throws when a follower could not be written. */
keepFollowers(p: { bookId; characterId; row: Row }): Promise<BookRef[]>
```

**`followChange`** goes down the link chain, nearest book first, one book at a time: `withBookOp`, `withCastLock`, read Y, read the row she links to, write Y. X's values are read again under Y's lock, so of two changes at once the later step always sees the newest voice.

For each value on Y:

| Y's value | X has a value now | X had one and the user removed it |
|---|---|---|
| lent (by the mark, or `oldLent(Y, before)`) | X's | removed |
| her own | stays | stays |
| none | X's | – |

- **X has a clone now:** clones are never lent. Y keeps what she has.
- **Y's or X's book is not confirmed:** only the mark is written, so `oldLent` need not be asked later. No voice changes.
- **Y is locked, or declined X's book:** not touched.
- **Y did not change:** the branch below her is not visited.
- **Y could not be written:** the branch stops there. The answer names the book. She keeps her old voice, safe by part 1. The same action on X again repairs her.

**`keepFollowers`** makes the values of the direct followers their own (`ownValue`), stores the voice if nothing was stored, and sets `ownVoiceId`. Their followers go on following them. No copy is made: part 1 makes one if somebody writes K. It runs *before* X's write, and if it fails X is not changed. If the process stops in between, the followers have the same sound as before.

**When a cast is confirmed**, `PUT /state` runs the same step after its own locks are released: each linked row of the book takes the present values of the character it is linked to where hers are lent, then the followers of the book's rows are visited. It never removes a voice.

**A stored voice is removed only when the user clears it**: Auto, removing a My voice, or a hand link to a character without a voice. A save, a confirm, an analysis or the automatic match never removes one because the other row has none.

**Running designs and waiting previews.** For X and for every follower that takes the new voice, the running design is discarded and the previews are dropped (`dropStagedPreviews(oldKey, rows)`), as `cast-copy-voice.ts` does. Dropping the previews matters: `keysAreIsolationCopies` would otherwise carry a preview onto the target's file when that file happens to be a copy of K. A running design needs nothing new: its key no longer matches and the landing throws `DesignVoiceChangedError` (owner decision noted at `qwen-voice.ts:502`). `followMovedHolder` stays for part 1 only, where the voice is the same.

**Locks.** No new class. The caller must hold no `book-op`. `performCastMerge` always runs inside one, so its two callers (`cast-merge.ts:543`, `cast-merge-suggestions.ts:129`) call the step after it. The books of the followers are looked up before X's write, for the repaired-book gate.

### 4. The actions

**The rule:** an action on one character writes her, and the characters that follow her. Nothing else. "All books" and the series rebaseline are the two actions for a whole series.

| Action | Request | X's row | Followers |
|---|---|---|---|
| Hand link | `link-prior` | `takeFromLink` from the target. Saves link, mark and voice in one write. Target has a clone: link saved, her values become her own. Target has no voice: lent values go | follow |
| Copy a designed voice | `copy-voice` | as today; all her own | follow |
| Pick, on a linked row | `PUT /voices/<her character id>/override`, `{ override, scope: 'book', bookId }` | the value is her own | follow |
| Auto, on a linked row | same, `override: null` | back to the linked character's present voice, all lent. None if that character has none | follow |
| Pick or Auto, row not linked | as today | as today. Auto for one row (`scope: 'book'`) drops the uuid when a row outside her group is on the file (`heldOutside`), so her next design cannot reach it | follow |
| Save after a design, linked row with a voice of her own | `scope: 'book'`, her character id | unchanged: the design already wrote her file | follow |
| Save after a design, voice lent or first design | `scope: 'series'`, as today | the shared file changed, so all rows on it changed | – |
| Assign a My voice | as today | her own | follow |
| "Only this book" | as today | as today | keep, before the write |
| "All books in the series" | as today | see below | follow |
| Remove a My voice | as today | as Auto, for that voice | follow |
| Merge X into M | as today | M's row | X's followers follow M, if M has a voice |
| "Don't reuse" | as today | as today, with `carryLent` for the rows that move along | as today |

The page sends `scope: 'book'` when the row has a `matchedFrom.bookId`, when `borrowsLink` holds (as today), or when her `voiceId` is another id than her own and no `sharedVoiceId` names it. It never sends a `voiceId` that can be Bob's.

**Series writes** (a pick or Save by voice id, "All books", the rebaseline) keep their walk, with two rules:

1. A pick or Save by voice id passes over a linked row with a value of her own, unless she is the row the write starts at. (Today only rows that `borrowsVoiceLink` are passed over, `voices.ts:727`; a row with the same id in every book is not.) "All books" and the rebaseline ask the user and write her too.
2. Afterwards, a written linked row's values are lent if the character she is linked to was written as well. Otherwise they are her own. So "All books" from a linked row keeps the whole chain together, as plan 312 says, and does not turn into a choice for one row.

**A link id is not a shared identity.** The series rebaseline of Wren finds her group by the write key (`inGroup`, `series-voice-group.ts:75`: equal link ids are enough). When Wren's `voiceId` is `bob`, Bob is in her group. He gets her voice, and a later design of Wren replaces what he plays (review of PR #6592, unchanged from main). New rule for who is in the group of the row the user re-voices:

| In the group | Not in the group |
|---|---|
| the same name or alias, as today | a row she only shares a `voiceId` with |
| a row in her link chain, up or down (`matchedFrom` with a book and character id) | |
| a row that shares on purpose: `sharedVoiceId` equals `voiceId` on her or on the other row, and names the other one's link id | |
| a row whose link id is **her own** id: the same id in every book, and rows that left a share with her (`ownVoiceId`, #6283: a rebaseline puts them back) | |

"Don't reuse" and "Not the same character" keep rows apart before all of this, as today. The key the group gets is her own id, or in a chain the link id of its topmost character; never `bob`. If the file the group would end on is also played by a row outside it, the group gets a copy first (what #6592 lands for a borrowed uuid; use that, do not add a second way).

**Same character again.** `takeFromLink` as for any target: lent values become that character's present ones, own values stay. The way back from a voice of her own is Auto.

**Locked row:** the link is not saved, as today. **`tuned` row:** can be linked now. Today it is refused (#3842), because a link would have replaced her voice. With the mark it cannot.

**Linking to a book she declined** goes through `takeFromLink` like every link, together with the rows of her book that moved with her. The follow step replaces the route's own follower move and rollback (`planRelinkFollowers`, `cast-link-prior.ts`).

**The automatic match** (a cast save in which a row's link changed) uses `takeFromLink` with two differences. If the new character has no voice, lent values stay. A lent designed voice that no other row uses becomes her own, because nobody is there to ask. It must not undo a hand link, which it does today on every visit to the confirm step: `link-prior` and `cast-add-from-roster.ts` write `matchedFrom.byHand: true`, and `applyVoiceMatches` and `series-reuse-link.ts` leave such a row alone. They also leave a row with a full link and no mark alone, because old hand links have no flag.

**A cast save with an unchanged link** changes no voice. It fills empty values as today, and marks what it filled. An unmarked row gets its mark when `oldLent` holds. `castAsRendered` takes `borrowedVoice` from the mark, so the page shows the same after a reload.

**#6591.** On a cast save, a Qwen slot with only a name, where that name is the lent slot's, is the lent slot: put it back whole, with `libraryUuid` and `provenance`.

**`clearStaleLink`** (`series-reuse-link.ts:237`) deletes the voice of a `reused` row today. It takes only lent values, and leaves a lent designed voice that no other row uses. Then `dropLink`.

### 5. The last character on a designed voice

`lastUse(leaving)` answers: which designed files would no row's slot name after this change? `leaving` is X and every follower that moves, now or at a later confirm. A row in any other book counts as a user, and so does a row waiting in a reuse carryover (`readCastRowsForVariants`). It is one library scan, the one the follower lookup already makes.

If there is such a file, the route changes nothing and answers **409 `last_voice`** with `{ books: n }`. The page asks: "No other character uses this voice. This changes 3 books. Change it anyway?" and sends `confirmLastVoice: true`. If a book could not be read, the first sentence is "Castwright could not read every book, so another character may use this voice."

**Never two questions in a row.** Where a question is asked already, `lastVoice: { books: n }` goes into that answer, its text adds the sentence, and its "yes" counts for both.

| Path | Can it drop the last use? | What happens |
|---|---|---|
| Auto, for one row or by voice id | yes, with or without followers | asks |
| Hand link | only if the lent voice is no longer used by its lender | asks |
| Copy a voice | yes | in the `voice_exists` question |
| Assign, "Only this book", "All books" | yes | in the replace question of plan 312 |
| Remove a My voice | no: a My voice is kept in the library | – |
| Pick a ready-made voice | no: the Qwen slot stays on the row beside it | – |
| Save after a design | no: the row stays on its file | – |
| Series rebaseline | yes | in its own dialog |
| Merge, and accepting a merge suggestion | yes: X's row goes | asks |
| Confirm | no: these followers were counted when X changed | – |
| Automatic match, `clearStaleLink` | no: the value becomes her own instead | – |
| Delete a book, "Start fresh" | yes | as today: the delete dialog is the question. Not changed here |
| Duplicate rows folded by an analysis | yes, when both have a designed voice | as today: nobody to ask. The base file stays on disk; its emotion versions go at the next start |

A base voice file is never deleted by any of these. What is lost is the way to it, and its emotion versions (`sweepOrphanVariantFiles`, `qwen-voice.ts:2444`).

### 6. What goes away

| Today | Replaced by |
|---|---|
| The five arms in `cast-link-prior.ts` (`shouldDenormaliseVoice`, `takesTargetUuid`, `copiedOtherSlots`, `linkedToTarget`, `rejoins`), `keepSourceVoice` for `tuned`, and `planRelinkFollowers` with its rollback | `takeFromLink`, `followChange` |
| `myVoiceLinkOf`, `isLentMyVoiceSlot` (`qwen-voice.ts:205-221`) with their two known gaps | `lentOf` |
| The `copied` and `sameLink` slots in `dropBorrowedVoices` (`cast-as-rendered.ts`) | the mark |
| `dropLentVoice` (`cast-slice.ts`) | the route's `castVoices` |

## State table

K, A, B, T are designed files; L is a My voice; P a preset. "Plays" is checked by the **bytes** of the file the render would read, never by the slot's name. After each row: design Z in place and check again; save every book and check again.

### X

| # | X before | Action | X plays | X's values |
|---|---|---|---|---|
| 1 | lent A and Kokoro | link to Bob (B, Kokoro P) | B; Kokoro slot P | lent |
| 2 | lent A and Kokoro | link to Bob, who has only B | B; no Kokoro slot | lent |
| 3 | lent A | link to Bob, who has no voice | none | – |
| 4 | row 3, then Bob gets his first design B | – | B, through the link | lent |
| 5 | lent A | link to Bob, who has a clone | A | own |
| 6 | own T, `tuned`; same id as Bob, and another id | link to Bob, then a Kokoro pick on Bob | T both times | own |
| 7 | own Kokoro P, lent A, engine Kokoro | link to Bob | P; Qwen slot B | Kokoro and engine own, rest lent |
| 8 | lent A, `tuned` | link to Bob | B | lent |
| 9 | lent A, locked | link to Bob | A | link unchanged |
| 10 | no mark, same file as the linked Wren, equal Kokoro slot, engine and persona | link to Bob (B only) | B on Qwen, Bob's persona | lent |
| 11 | no mark, another file; or only an equal preset or My voice | link to Bob | hers | own |
| 12 | lent A; Wren has moved to T | link to the same Wren | T | lent |
| 13 | lent A | automatic match to Bob; to Bob without a voice | B; A | lent |
| 14 | linked by hand to Bob, and an old full link without a mark | automatic match to Wren | B | unchanged |
| 15 | persona generated by the app on a lent row | link to Bob | Bob's persona | lent |
| 16 | lent L | pick Kokoro, then Save with `qwen-L` | L, with `libraryUuid` | lent (#6591) |
| 17 | lent L | assign L to her | L | own: an emotion version is refused |
| 18 | own T, `reused`, link stale at analysis | – | T | own, no link, no `linkedVoice` |

**Actions made on Wren, who is linked to Bob, has a voice of her own and Bob's `voiceId`.** Bob is on B. Another Wren in a third book follows her; a fourth row has Bob's `voiceId` too.

| # | Action on Wren | Wren | Her follower | Bob and the fourth row |
|---|---|---|---|---|
| 19 | pick Kokoro P | P | P | byte for byte unchanged |
| 20 | Auto | B, lent | B | unchanged |
| 21 | design, Keep, Save | the new voice | the new voice | unchanged, also B's bytes |
| 22 | 19 to 21 with a lent voice and the same id in every book | as above; 21 changes the shared file, so all rows on it change | | |

### Y

Y is on K with X. Z is on K without a link.

| # | Y | relink, copy, assign | Auto on X | preset pick | "Only this book" | X gets a clone |
|---|---|---|---|---|---|---|
| 23 | lent, confirmed | X's new voice | X's new voice, or none | the preset | K | K |
| 24 | no mark, on K; also with an old `sharedVoiceId` | as 23 | as 23 | as 23 | K | K |
| 25 | linked, nothing stored | as 23, through the link | as 23 | as 23 | K, stored now | none, as today: a clone is never lent |
| 26 | lent Qwen, own Kokoro pick | her Kokoro; new Qwen slot | her Kokoro | her Kokoro | her Kokoro; K | her Kokoro; K |
| 27 | locked on K; or own T; or declined X's book | unchanged | unchanged | unchanged | unchanged | unchanged |
| 28 | her book not confirmed | K; after confirm X's new voice | K, before and after confirm | K; after confirm the preset | K | K |
| 29 | X's book not confirmed | K; X's new voice after X's book is confirmed | K | as before | K | K |
| 30 | Y2, linked to Y | as Y | as Y | as Y | as Y, still follows Y | as Y |

| # | X | then | Y plays |
|---|---|---|---|
| 31 | X stays on K and is designed in place; Y's book not confirmed | – | X's new voice at once: the same file, **as on main today** |
| 32 | deleted with her book | design Z | K |
| 33 | reparse, "Replace manuscript" or "Start fresh": her cast file is gone | design Z | K |
| 34 | link cleared by an analysis (`clearStaleLink`) | design Z | K |
| 35 | folded into another row by an analysis | design Z | K |
| 36 | `cast-reject-orphan` ends the alias her link used | design Z | K |
| 37 | a bundle overwrites her book, with another cast | design Z | K |
| 38 | merged into M by the user | design Z | M's voice; K if M has none |
| 39 | any of 32 to 38 | design **Y** | the new voice; Z and X unchanged |
| 40 | X links to Y, who follows X | design Z, then Auto on X | Y keeps a voice at each step |

For 32 to 37 also run Y2, an emotion version of Z, and Y's book not confirmed.

### The rebaseline and Bob

Wren's `voiceId` is `bob` in each state. After the rebaseline of Wren, design her once more. Bob's row and Bob's file are byte for byte the same each time.

| # | State | Told apart by |
|---|---|---|
| 51 | (a) Wren has the own-voice mark; Bob is in another book | the mark: she left that share |
| 52 | (b) Wren has the own-voice mark and a full link to an earlier Wren; Bob is in her book | the link: it names the earlier Wren, who **is** re-voiced with her |
| 53 | (c) no mark, no link; Bob is in another book, on another file | different files: they share nothing |
| 54 | (c) the same, both on the identical file | cannot be told: owner question below |
| 55 | `sharedVoiceId: bob` on Wren | shares on purpose: Bob changes with her, as today |
| 56 | full link from Wren to Bob | linked: Bob changes with her, as with "All books" |
| 57 | Sparrow left a share with Wren (#6283); rebaseline of Wren | Sparrow is put back, as today |
| 58 | row 53 and 54, with a pick, Auto and Save in the drawer instead | the request names Wren's own id: Bob unchanged |

### Stops and failures

| # | What fails | Expected |
|---|---|---|
| 41 | The process stops after X's write | Y and Y2 on K, safe from Z. The same action again moves them |
| 42 | It stops after Y, before Y2 | Y on the new voice, Y2 on K and safe: Y is no longer on K, so Y2 is left behind |
| 43 | It stops after `keepFollowers`, before X's write | all sound as before |
| 44 | It stops inside a group move (Y2 on the copy, Y on K) | the next write to K finishes the move, by the existing record |
| 45 | Y's cast cannot be written, or her lock times out | X changed; the answer names the book, without a path |
| 46 | "Only this book", and a follower cannot be written | nothing changed on X; a sentence names the book |
| 47 | A series book cannot be read | X's change goes through. A design of Z is refused, with the title, as today |
| 48 | Two changes of X at once | Y ends on the voice X ends on |
| 49 | A design of X or Y is running, or a preview waits, during a relink | design discarded, preview gone; the target's file has the same bytes |
| 50 | `last_voice` is answered and not confirmed | every file and every cast byte for byte as before |

**History.** Rows 1, 10, 23, 24 and 28 again after each of: a series rebaseline; "Don't reuse" and linking again; one cast save from a page loaded before the change; a design of X in place; "Only this book" on X, then X back on K.

## Tasks

Test first, one commit each, one PR. Start after #6592 is on main. Each task turns its own rows green; no failing test is left for a later task.

| # | Task | Files | Done when |
|---|---|---|---|
| 1 | **Protection.** `leftBehind` in `planVoiceGroups`; the group of one; `moveVoiceGroup` accepts such a root; `dropLink` (without the mark) in the cast save and `clearStaleLink` | `voice-uuid-fork.ts`, `qwen-voice.ts`, `linked-voice.ts` (new), `book-state.ts`, `series-reuse-link.ts` | Rows 32 to 37, 39, 42, 44, 47, from casts written by hand: X on another file, on a My voice, without a slot but with the old uuid, without anything; row gone; cast gone; book gone; Y alone and with Y2; Y not confirmed; two rows left behind apart; an emotion version; a removed link; a kept row whose mark names her own id; X, Y and Y2 re-voiced together before X leaves; a row that shares with Z on purpose and changes with Z. Counter-tests: X still on K and designed changes Y with no copy, and the other way round. All #6429 tests pass unchanged |
| 2 | **The mark: pure functions and the places it must survive.** No route uses it | `linked-voice.ts`, `handoff/schemas.ts`, `merge-analysis-cast.ts`, `preserve-cast-voices.ts`, `openapi.yaml`, `api-types.ts`, `cast-slice.ts` | Rows 1 to 12 on plain rows. A row with a mark comes unchanged through a PUT with a forged or missing mark, a re-analysis and a reparse. The analyzer grammar has neither `linkedVoice` nor `byHand` |
| 3 | **The page names the row.** Pick and Auto on a linked row send `scope: 'book'` and her character id; Save does when she has a voice of her own | `profile-drawer.tsx` | Component tests on the exact request for linked/not linked, own/lent, `voiceId` of somebody else with and without `sharedVoiceId`. Through the route: Bob and the fourth row unchanged in rows 19 to 21; row 58 |
| 4 | **Every writer keeps the mark.** Cast save, analysis link, `clearStaleLink`, `carryLent` in the writers of `qwen-voice.ts` that move rows (`movedMember`, `separateVoiceLocked`, `carryStranded`, the uuid mints, `withRekeyedVariants`, `shareFirstDesign`, `persistSlot`), the generated persona, #6591, `borrowedVoice` from the mark; the guard test | `book-state.ts`, `cast-as-rendered.ts`, `series-reuse-link.ts`, `qwen-voice.ts`, `cast-design.ts` | Rows 15, 16, 18. "Don't reuse", a group move and a series mint keep lent values lent. A second save with nothing changed writes the same bytes. `myVoiceLinkOf`, `isLentMyVoiceSlot`, `copied`, `sameLink` are gone |
| 5 | **Relink.** The route and the automatic match on `takeFromLink`; `byHand`; previews dropped; curated errors (`requestFailureMessageFs`); refused during an analysis of X's book | `cast-link-prior.ts`, `cast-add-from-roster.ts`, `book-state.ts`, `cast-slice.ts`, `series-reuse-link.ts`, `layout.tsx`, `api.ts` | Rows 1 to 14 and 49 (X) through the route. The old expectations at `cast-decline-voice-link.test.ts:921-990` and `cast-link-prior.test.ts:387-493` say the new rules |
| 6 | **The follow step**, used by hand link, copy, merge and confirm | `voice-follow.ts` (new), `cast-link-prior.ts`, `cast-copy-voice.ts`, `cast-merge.ts`, `cast-merge-suggestions.ts`, `book-state.ts` | Rows 23 to 30 for relink and copy, 38, 40, 41, 45, 48, 49 (Y). `planRelinkFollowers` is gone. The lock guards pass with no new exception |
| 7 | **Pick, Auto and series writes** | `voices.ts`, `assign-voice-shared.ts` | Rows 6, 19 to 22, 23 to 30 for these actions |
| 8 | **My voices and the rebaseline.** `keepFollowers`, "All books", remove | `voice-library.ts`, `voice-override-linked.ts`, `assign-library-voice.tsx` | Rows 17, 23 to 30 for these actions, 43, 46; "All books" from a linked row, with the linked character in the series list and not in it. The rebaseline reaches a same-id row on a preset with no uuid |
| 8b | **The rebaseline's group.** The rule of section 4 in `inGroup` and in the choice of the key. Needs nothing from tasks 2 to 8; can go with task 1 | `series-voice-group.ts`, `voice-override-linked.ts` | Rows 51 to 57, one test per row through the route with the request the modal sends (`name: 'qwen-<uuid>'`, empty `failed`), then a design of Wren |
| 9 | **The last voice** | the routes of section 5, their dialogs | Every line of that table, row 50, and that no path asks twice |
| 10 | **Messages, browser test, records.** One line after a change: "Wren's voice also changed in Book Three.", "Wren keeps her voice in Book Three.", or "Wren's voice could not be changed in Book Three. Try again." Plans 310 and 312, both release notes, `INDEX.md`, the call-site count in `CLAUDE.md`, the on-box row on all three surfaces | cast flow files, `e2e/`, docs | Link by hand, reload, the drawer shows the new voice as the linked one; one case at phone width. `check:onbox-register`, `check:plan-numbers`, `check:utf8` |

Task 1 stands alone: it stops the loss of voices without any of the rest. It can be its own PR.

## Invariants to preserve

- A write to a voice file changes the writer, the rows linked with her on that file, and rows that share it on purpose. Nobody else.
- No relink, copy, pick, clear or assign writes or deletes a base voice file.
- A stored voice is removed only by a user's clear.
- A request made on one character never names another character's voice id.
- A clone is never lent and never copied.
- `followChange` and `keepFollowers` are called with no `book-op` held, and take one book at a time.
- A row without a mark reads as it did before.

## Test plan

- Vitest, server: the state table as data, checked by file bytes, with the helpers of `own-voice-write-paths.test.ts`. Write the expected letters by hand from this plan. A recorded result would only repeat the code.
- Vitest, frontend: the exact request of the drawer; `applyManualMatch`, `applyVoiceMatches`, the keep lists.
- Playwright: task 10.

**Checks by breaking the code.** Each must turn a test red. Undo it before the next.

| Break | Must fail |
|---|---|
| `leftBehind` always false / true | 32 to 37 / the counter-tests of task 1 |
| it looks at the uuid of the linked row and not at her slot | X cleared with her old uuid |
| it stops at a linked row with no slot | Y2 → Y (nothing stored) → X on K |
| the group of one is skipped again | 39 with Y alone |
| the exception for `sharedVoiceId` is left out / holds without the character being on K | the #6283 cases `linked shared` in `own-voice-write-paths` / X, Y, Y2 re-voiced together, then X leaves |
| `dropLink` sets no own-voice mark | the removed link |
| `lentOf` ignores `from` / ignores the value | a changed link with an old mark / row 27 with a mark that names K |
| `ownValue` clears the whole mark | row 26 |
| `carryLent` left out of the group move | row 28 after a design of Z, then confirm |
| `oldLent` takes only the uuid | row 10 |
| `followChange` uses X's row as given and does not read it again | row 48 |
| `followChange` removes a voice when the other row has none | rows 28 (Auto) and 38 |
| `keepFollowers` after X's write | row 46 |
| the walk by voice id does not pass over own values | row 6 with the same id |
| "All books" marks the picked linked row as her own | "All books", then a relink of the character she follows |
| previews are not dropped | row 49 with a target file that is a copy of K |
| the generated persona counts as hers | row 15 |

### Manual acceptance walkthrough

One row in the on-box register (a GPU with Qwen):

1. Three confirmed books. Wren in Two is linked to One, Wren in Three to Two. Make a chapter in Three.
2. Link Wren in Two to another character. The page says Three changed too. Make the chapter again: the new voice, on Qwen.
3. Give Wren in Two a My voice with "Only this book". Design the first character's voice again. Wren in Three sounds as in step 2.

## Out of scope

- Finding and repairing rows that were split before this change. Auto on a linked row brings the linked voice back.
- Two rows on one file with no link between them (#6585, plan 310).
- Voice files in a backup (#485, plan 316).
- A row that waits in the reuse carryover (between "Start fresh" and the next analysis) is not seen by the holder scan. If Z is designed in that time, that row itself comes back on Z's new voice. True on main; see "Known gap".

**Known gap, found while reading.** `loadOtherBooks` (`voice-uuid-fork.ts:187`) skips a book without a cast. Only the emotion-version sweep looks into the carryover (`readCastRowsForVariants`). This is about X's own voice and not about linking. It needs its own bug issue and fix: refuse the design, or read the carryover as holders and move them.

## Owner question

**Two characters with different names play the identical designed file, and nothing says why (row 54).** Example: in Book One there is Wren, in Book Two there is Bob. Both play the same designed voice. They have no link and no common name or alias. An old version of Castwright wrote exactly this in two cases: when you once re-voiced a renamed character as one person, and when an old "Assign" borrowed Bob's voice for Wren. You now re-voice Wren in the whole series. Should Bob change too?

*Recommended: no.* Wren gets the new voice, Bob keeps his. If they are one person after all, link them, and they sound the same again. With "yes" Bob's voice is replaced, and if he was somebody else it is gone. The plan is written for "no"; "yes" is one more line in the group table (the same file and the same link id), row 54 turns round, and nothing else changes.

This is not the same as decision 3. There, a link says who the other character is. Here there is none.

## Calls made in this plan

- A follower that could not be written is reported, not rolled back. X's change stands. A rollback across books was in the first draft and is not needed: her voice is safe either way.
- A cleared voice does not reach a follower in an unconfirmed book, now or at confirm: a confirm removes nothing. She keeps the voice until the user presses Auto on her.
- Linking by hand to a character without a voice takes the lent voice away. She then gets that character's first voice by herself. The automatic match does not do this.
- Picking the voice she already has does not make it her own. An assignment or a copy does.
- A first design on a linked row whose character has no voice is shared with that character, as today.
- A merge counts as a voice change for X's followers.
- An explicit `explicit` flag on the series pick (second comment on the issue) is not needed: no page sends a Qwen pick for a series any more except the Save after a design. "All books" and the rebaseline are the explicit choices, and both write name and uuid together.

## Ship notes

Not shipped yet.
