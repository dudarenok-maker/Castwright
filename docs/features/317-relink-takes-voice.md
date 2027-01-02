---
status: active
shipped: null
owner: dudarenok-maker
issue: 6391
---

# 317 — A linked character takes the voice of the one she is linked to

> Status: active. All tasks are built: tasks 1 and 8b (#6597), task 2 (#6608), task 11 (#6610), the server half of task 3 and the drawer's Save (#6609), and tasks 4 to 10 with the rest of task 3 on `feat/server-6391-relink-takes-voice` (#6391). Still owed: the walkthrough on a real voice engine.
> Key files: `server/src/workspace/voice-uuid-fork.ts`, `same-person.ts`, `linked-voice.ts`, `last-voice.ts`, `series-voice-group.ts`, `server/src/routes/voice-follow.ts`, `prepare-link.ts`, `cast-save-links.ts`, `cast-save-marks.ts`, `voices-auto.ts`, `pick-question.ts`, `cast-link-prior.ts`, `cast-copy-voice.ts`, `voices.ts`, `voice-library.ts`, `book-state.ts`, `qwen-voice.ts`, `src/modals/profile-drawer.tsx`, `src/store/cast-slice.ts`, `src/lib/follower-lines.ts`, `src/components/use-last-voice-ask.tsx`
> URL surface: the cast page and the character drawer
> OpenAPI ops: `POST /api/books/{bookId}/cast/link-prior`, `POST .../cast/{characterId}/copy-voice`, `PUT /api/voices/{voiceId}/override`, `POST` and `DELETE /api/voice-library/{voiceUuid}/assign`, the two merge routes
> Issues: #6391, #6591, #6597. Builds on plans 310 and 312, and on #6429 and #6585.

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
7. Wren and Bob play the identical designed file, with no link and no common name or alias. Wren is re-voiced in the whole series: **Bob keeps his voice**. If they are one person, linking them brings them together. *(2026-12-28, row 54)*
8. Three follows Two, Two follows One, all on one voice. Two is deleted, or waits for its analysis. One is redesigned: **Three changes with her**. *(2026-12-28, rows 59 to 64)*
9. A ready-made voice is picked for a character who follows others: the app **asks "whole series or only this book"** when linked books would be affected. "Whole series" writes the linked group. "Only this book" makes it her own choice. *(2026-12-28, rows 65 to 68)*
10. A My voice kept through "Only this book": a redesign of that My voice **reaches her**. Deleting it **asks first** and lists every character who uses it, unconfirmed books included. *(2026-12-28, rows 69 to 71)*
11. Auto on X while a follower's book is not confirmed: the follower **keeps her voice**, also when that cast is confirmed later. *(2026-12-28, row 28)*
12. An analysis removes an outdated link: she **keeps the voice she plays as her own**, also when it only came through the link and others still use it. From then on neither changes the other. The one exception is 16. *(2026-12-31)*
13. *(Follows from decision 5.)* A lent voice is redesigned on the linked character: the character she is linked to changes too, because they are on one voice. *(2026-12-31)*
14. *(As today.)* A hand link of a character whose own, never saved voice has no file: the linked voice replaces it. The automatic match, the follow step, a save and an analysis leave such a row alone. *(2026-12-31)*
15. The automatic match moves a link that an analysis made to a different character: **only the link moves**. She keeps the voice she has as her own, also when it was lent. A hand link still takes the new voice. *(2026-12-31)*
16. An analysis removes a link because the two books now have **different languages**: she loses the voice that came through the link. A voice of her own stays. *(2026-12-31)*
17. The user changes the gender or age of a linked character so that it no longer fits, and saves: the link goes and she **keeps the voice**. *(2026-12-31)*
18. She is linked by hand **back to the book she declined**: she takes that character's voice, also when a voice was designed for her after "Don't reuse". The file of that design stays. This is the one exception to "a voice designed for her stays hers" (1). A My voice, a clone and a ready-made voice picked for her stay. *(2027-01-01; the same as the owner's earlier decision "adopt Book 1's voice")*
19. After "Don't reuse" she is on a copy of the declined character's voice. She is linked by hand to **somebody else**: an **untouched** copy counts as lent, and she takes the new character's voice. A voice designed or picked for her after "Don't reuse" stays hers. *(2027-01-01)*

They replace two older rules pinned in `cast-decline-voice-link.test.ts:921-990` ("a re-point moves only the re-pointed row", "a re-point always takes the target's voice, even over a designed one").

## What happened before this work

Main `490973940`. "Probe": run through the real routes in a throwaway test with a fake voice engine (deleted since).

| Case | Before | Checked |
|---|---|---|
| Wren in Three is linked to Wren in One, saved, then linked to Bob in Two | Keeps Wren's Qwen file, Kokoro voice, engine and persona; only `voiceId` becomes Bob's | Probe |
| X leaves K in any way (another voice, a My voice, Auto, row gone, cast gone, book deleted); then Z is designed | Y and Y2 play Z's new voice | Probe, 7 ways |
| Y was left behind on K and is designed herself | Z gets Y's new voice | Probe |
| Y was left behind; Z gets a new emotion version | Y's emotion version is overwritten | Probe |
| X copies a voice; Y's book is saved again | Y stays on the old voice | Probe |
| Drawer, Wren linked and with a voice of her own: a pick or Auto | The request now names the book and the character (`bookId`, `characterId`, #6604) but still has no `scope` (`profile-drawer.tsx`), so it still goes by voice id: every confirmed book with that id is written (`voices.ts:924`) | Read |
| #6591: pick Kokoro, then the lent My voice again | The slot loses `libraryUuid` | Probe |
| #6597: Wren in Three keeps her voice and waits in the reuse carryover; Zed on the same file is designed | Wren's voice is overwritten | Probe |
| Rows without a `voiceUuid`: the design mints one, stamps it on every row with that link id, and the landing takes the new key for private (`qwen-voice.ts:2752`, `:2818`, `:3047`) | A row that was left behind, or has the own-voice mark, gets the new voice | Probe, 4 ways |
| Wren carries `voiceId: bob`; Bob in Two has no voice; Wren is designed in the drawer | Bob gets Wren's uuid, and her slot when she already had a file | Probe, both ways |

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

**A row was left behind** when it is linked, has a Qwen slot on K, and the character it is linked to is **not on K any more**. Walk up `matchedFrom` (through the id history). A linked row with no slot of her own is passed through. Where the walk ends decides:

| The walk ends at | Means |
|---|---|
| a row with a slot on K | the walk goes on up. If it ends on K (no link above), she is not left behind: she changes with that row (decision 5). If it finds that row left behind, she is left behind with her |
| a row with a slot on another file | **left behind**. The source moved; names do not matter. (A link with a `bookId` and no `characterId` is the exception: not left behind) |
| nothing: the book, cast or row is gone, a loop, or the last row has no slot and no link | the source is gone. See "The source is gone" |
| a book that cannot be read | not decided, so not left behind: as on main. The design is refused by the existing check wherever main refuses it |
| a row with the own-voice mark, or one that shares K on purpose (below) | not left behind: she heads a group of her own, and the rows that follow her go with it |

**The source is gone (decision 8).** There is no link left to walk, so look at the other rows on K. The question is asked for the topmost row of the walk that has a slot on K; the rows below her change as she does. She is **not** left behind if one of them, in her series, is the **same person** by `sameByNameOrRow` (`same-person.ts`: a name or alias, or the same id with the same link id, and neither marked "Not the same character"), has no own-voice mark, and is not left behind herself. Otherwise she is left behind.

- **A link that names an id the source book does not have, when that book shows no id history, is not decided this way (#6735).** The history file may be hidden, and the id retired to a character who is moving off K. Such a row is left behind, together only with rows in the same state: she never changes with a namesake who stays on K. A library analysed before id histories existed can hold such links, and its rows then keep the voice they had.
- A source that moved to another voice is never confused with this: she still exists, and the walk finds her on her file.
- **"Waiting for analysis" is not "gone".** The rows of such a book are in `cast-reuse-carryover.json`. The scan reads them, as `readCastRowsForVariants` already does (`voice-uuid-fork.ts:649`), so the link is walked as usual.

What cannot be told apart, and what happens then:

| On disk | Could be | Result |
|---|---|---|
| Two is gone; One has another name than Three and no alias in common | one renamed person, or two people | Three keeps K. A split; one link repairs it |
| Two is gone; One has the own-voice mark | the user kept One apart | Three keeps K |
| Two is gone; One is in another series | – | Three keeps K |
| Two moved to another voice, Three could not follow, and Two was deleted **after that** | the case of decision 8, byte for byte | Three changes with One. This is the one state in which a voice is replaced that part 1 protected before. If the user had kept Three ("Only this book"), she has the mark and stays |

**The re-voice window is not a departure (#6776, derived from #6601 and #4948).** A design from the window beside a book that cannot be read moves X, who is on a My voice, and the rows that follow her to a new uuid. X's slot names the My voice until Approve, so the move records `designUuid` on that slot. While it equals X's `voiceUuid` and a follower is on that file, she is not left behind. An assignment drops the field, so a My voice assigned with no window design after it protects the follower as the table says.

A left-behind row is treated like a row with an own-voice mark:

- She and the rows that follow her on K are one group. **Rows left behind by the same departed character are one group too**, so Wren in Three and Wren in Four do not end on two copies. The copy's record (`groupRoot`) then names the departed row (`bookId|characterId`).
- Z writes K: the group moves to one copy first. She sounds as before.
- She writes K herself: the group moves off K first, if anybody else is on it. Z sounds as before.
- In such a group no row is the root: each keeps its `voiceId` and its link.
- A row with a **cloned** Qwen slot is never one. A clone is not copied. Nor is a row whose Qwen slot is a My voice (it has a `libraryUuid`).

**One exception: a row that shares K on purpose.** Her `sharedVoiceId` equals her `voiceId`, and the character with that id has a slot on K. She changes together with that character (#6283), even if she also has a link to somebody on another file. The character with that id must really be on K: when X, Y and Y2 were once re-voiced together and X then leaves, Y and Y2 still carry the mark, and they were left behind.

"Changes together" also holds when that character was left behind herself: the two are then one group, and so is a row on K that the sharing row is linked to, or that is the same person as she is. A re-voice writes the mark on every row whose id is not the link id, so an ordinary library has these rows. Of several rows with that id on K, the one up her own link chain counts, then one in her book, then one that was not left behind. When her links lead to a row on K with the own-voice mark, she stays with that row, as on main.

**The same person without a link** (row 72). A re-voice can take Two and Three along and leave One behind, because One is not confirmed or cannot be read. Two is then left behind, as part 1 sees it, and Three, the same person with no link, is not. They stay one group: a row on K that is the same person, in one series, as a left-behind row is in her group. When the character who left still exists, only a common name or alias counts here, because an equal id proves nothing there (row 40a). The one exception is row 63: when the character who left was linked to a row still on K, those who followed her went with her, and the equal name does not bring them back.

**This covers every way X can leave or vanish**, because it looks at where X is now, not at how she left. No route that moves X has to do anything for Y's safety.

More changes in the same place:

- **One test for all.** `planVoiceGroups` (`:427`) and `unmovableHolderBook` (`:522`) use the same "own mark or left behind". Before this plan the second one asked only for the mark, so a left-behind row in a book without a `bookId` was overwritten. With this the design is refused with the existing sentence.
- **A group of one.** `planVoiceGroups` gives up on a writer who is alone in her group, because `readRowForDesign` moves such a row when its link is only borrowed. It does not move a left-behind row, nor one whose own-voice mark names her own id. Those count as a group. A marked row alone with no `voiceUuid` counts only when somebody else is on the file.
- **Rows without a `voiceUuid`.** A freshly minted key is not private: the mint has stamped it on every row with that link id. So `newKey` is only true when the design had already moved the row off its key before the landing (`newKey = !!movedFrom`), and after a mint on a row that was not moved the holders move off the minted key before the landing. The two refusals (`refuseIfSeriesUnreadable`, `refuseIfHolderUnmovable`) are not asked again on a minted key: they were asked on the old key before the render. A left-behind group without a uuid and with nobody else on the file is not moved; the mint gives it its uuid. Without that last rule, two designs of one link at the same time end on two voices (#4072).
- **Rows waiting in the carryover** (#6597). A group move writes the file the rows are in now: `cast.json`, or the carryover while there is no cast. It chooses under the cast lock. A starting analysis reads the carryover under the same lock and writes it into `cast.json` at once (`materialisePriorAtRunStart`), so no move is lost.
- **A book that is not confirmed** (#6621, #6597). No group moves before Confirm. The designed row leaves K for a file of her own when anybody else needs K, inside her own book. The rows of that book on K that are the same person go with her. Everybody else stays on K, so no file is copied for them: somebody else, a row marked "Not the same character", a row with a voice of her own and those who follow it, and, when the designed row has the own-voice mark herself, every row that is not on her link id.
- **Ask again inside the lock.** `land`, and Keep of a preview under its cast lock, plan the groups once more (`refuseIfGroupAppeared`). If a group is still held on the file, they answer `DesignVoiceChangedError` and nothing is written; after a refused Keep the preview waits for another one. `land` does not ask for a preview or a `newKey`, and neither asks when there is no file at the key: there is no voice to lose. In an unconfirmed book the question is the isolation's own (`mustIsolateUnconfirmed`): does somebody who does not change with her use the file? Asking for the groups there refused designs that the isolation had just made safe, some of them every time.
- **A link that is removed**, by an analysis or by a cast save. A row with no link is not "left behind". It takes no voice any more, except for a changed language (decision 16, see `clearStaleLink` in part 4).
  - What she played only through the link is stored on her row first: a designed voice with its uuid, a My voice as the whole slot with its `libraryUuid`, a ready-made voice with its engine, and the persona. A clone is not passed on. A designed voice **without a uuid** gets a uuid with a copy of its file.
  - Then `dropLink(row)`, which sets `voiceId` **and** `ownVoiceId` to her **own id**, no longer to the `voiceId` she had. Reason: an own-voice mark that names Bob's id means "she once left a share with Bob", and the next series rebaseline or "All books" of Bob would take her back (rule 5 of `samePerson`). No other file is copied: the own-voice mark makes part 1 copy it when either of the two is written. It also deletes `linkedVoice`, so the mark cannot come back to life with a later link.
  - A `voiceUuid` stays on the row only when her designed voice needs it: one left over beside a My voice or a ready-made voice goes, or it would be taken for a voice designed for her.
  - If the source cannot be read, the link stays until the next analysis. The link pass of an analysis leaves a row with an own-voice mark alone.
  - Whoever deletes `matchedFrom` deletes `linkedVoice`. That holds for `withoutVoiceLink` and `withDeclineMark` too. A caller that puts `matchedFrom` back puts the mark back.
  - This is task 4 and not task 1: it separates rows that change together on main.

Moved members keep their lent values lent (`carryLent`, part 2). X can always leave K, also when a series book cannot be read.

`copiedFor` and `groupRoot` stay: they find a group move that stopped half way.

**Prototype.** All of part 1 except `dropLink`, about 130 lines in `voice-uuid-fork.ts` and `qwen-voice.ts`, run through the real design route. 39 cases ran on main too: 26 end differently from this plan there. With the prototype all of them come out as planned, except the removed link, which needs `dropLink`. A 40th case, a group that appears between the scan and the landing, is stopped by the plan inside the lock and loses the voice without it. Row 64 was not run. 1827 existing tests in 38 files around designs, links, copies and "Don't reuse" ran with it: 1826 pass. The one that fails (`own-voice-design-moves.test.ts`) counts the library scans of a design. The plan inside the lock makes that 2 instead of 1. (3 since the review of PR #6799: a row with no link and no mark can be in a left-behind group too, so every design asks.) Tasks 8b and 3 and parts 2 and 3 have no prototype; the two cases of task 3 were only shown to fail on main's code path. It is not committed; the cases are listed under task 1.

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

**A value is lent** when `from` names the row's present link and the value on the row equals the value in the mark. Each engine, the engine choice and the persona are judged one by one: Wren can have a Kokoro voice of her own and a lent Qwen voice. The uuid goes with the Qwen slot. A cloned slot is her own even when it names no file. Emotion versions are not compared.

| On disk | Means |
|---|---|
| no `linkedVoice` | saved before this change, or not linked |
| a value that equals the mark | lent |
| a value that differs from the mark, or is not in it | her own |

A writer that forgets the mark makes a value her own. That is the safe side: she keeps the voice.

| Function in `linked-voice.ts` | Does |
|---|---|
| `lentOf(row)` | which values are lent |
| `takeFromLink(row, voice, from, context)` | replaces lent values and fills gaps from `voice`, writes the mark. Own values stay. A row that holds a clone gets no gap filled and no engine or persona of his (a voice of her own that plays keeps its engine): nobody else's voice is put beside a clone. A uuid goes with a designed slot only, never beside a My voice, except the entry's own (equal to the slot's `libraryUuid`). `context`: the project's default engine, the language of her book, and her row as a render sees it before the link. See "The engine after a link" |
| `carryLent(before, next)` | what was lent on `before` and has another value on `next` stays lent. Never on the result of `ownValue`: it goes by what was lent before, so the value would be lent again |
| `ownValue(row, engine)` | this value is hers: takes it out of the mark |
| `oldLent(row, source)` | an unmarked row on the identical designed file as `source` (decision 3): everything on it that equals `source` is lent |
| `dropLink(row)` | see part 1, "A link that is removed" |

Building added more: `markFilled` (a cast save and an analysis mark what they filled), `lendDesign` and `markWritten` (a design or a write records what it put on a linked row), `withGeneratedPersona`, `lentByPlay` (an old row with no mark is compared by what she plays), `lendDeclined` and `lendCopy` (decisions 18 and 19), `holdsOwnVoice`, `playingEngine` and `hasOwnVoiceMark`.

**The engine after a link.** First, what does she play before the link? That is worked out as the render does it: her row with an empty Qwen slot filled through the old link, the project's default engine, the engines the language of the book allows, and the fallback for a missing Qwen voice.

- *A voice of her own* (designed, picked or cloned): she plays exactly that voice after the link.
- *Anything else*: she plays what the linked character plays. If that voice cannot go on her row, because she has one of her own there or he plays an automatic one, she plays a voice the link gave her that the book's language allows, Qwen first. If there is none, she is on the linked character's engine. She plays an automatic voice only when the link gives her none that can play. A clone is never lent: linked to a character with one, she keeps all her voices as her own, and the one that plays. She keeps **everything** she had only through the old link, and it is stored on her row: the Qwen voice with its uuid, its persona and the emotions a render finds files for, a Kokoro or Coqui voice, and also a **My voice**, stored as the whole slot with its `libraryUuid` (as `keepFollowers` does), also when the row has no uuid. A clone is the one thing that is not stored. A Qwen voice with no uuid gets one, with a copy of its file, before `takeFromLink` runs.

Her own voices stay on the row, also when they are silent. The engine is stored, also when she had none: a render and a cast save fill an empty Qwen slot through the link and set a missing engine, and that could silence her voice. So she stays on that engine when the project's default engine changes later.

A link does not repair a row the render refuses. A chapter with a cloned voice that is not on her engine, or that has no file, is refused before and after.

**What happens before `takeFromLink`**, in this order, for the row that is linked and for each follower:

1. A row without a mark is judged against the row it is linked to now (`oldLent`).
2. A designed voice that was never saved is her own: a `voiceUuid` whose file exists, no Qwen slot, and a uuid that is neither the linked row's nor the mark's. Its slot is stored first. A uuid with no slot that did come through the link is dropped.
3. A slot that `withoutDeadSlots` leaves out is left out here too. Any other slot whose file is missing stays hers: a file that is missing now must not cost her the voice for good.
4. A voice she keeps gets a uuid if it has none.
5. `markLinkedCloneSlots` runs on **copies** of both rows. The label never reaches `cast.json`.
6. `shown` and `voice` are what `castAsRendered` gives; the engine and the language are those of the written row's own book.

**`oldLent`** needs both rows on the same file (`qwenStorageKey`), both with a Qwen slot. It is false for a locked row and for a row with an own-voice mark. When the file proves the copy, equal Kokoro and Coqui slots, engine and persona are lent too: one save copied them together. Without that, an old Wren linked to Bob would get Bob's file and still speak with Wren's Kokoro voice. Equal presets or equal My voices alone prove nothing; they stay hers.

**What makes a value her own:** a pick, a copy or an assignment made on her; a design in an unconfirmed book; a design that moves her, or the group she heads, onto a copy because she left the share ("Only this book"); a mood designed for her while the character she is linked to is on another file, so that it changes nobody else; a cast save of a locked row; a link that an analysis or a cast save removes (part 1, "A link that is removed"). **What does not:** `tuned` (every Save sets it); writing back the value she already has; a design on a lent voice in a confirmed book, which writes the shared file and changes both characters; a persona the app generated (`writeVoiceStylePersona`, `cast-design.ts:225`), which is recorded as lent.

**`ownVoiceId` keeps its meaning and its place.** The keep step (part 3) and `dropLink` set it. `takeFromLink` deletes it, and an outdated `sharedVoiceId`, unless her Qwen voice is her own. Her `voiceId` is always the link id of the character she is linked to, as today. Which rows a write that starts at one row leaves out does depend on it (part 4, "Which rows a write that starts at one row leaves out").

**Where the field has to survive:**

| Place | Rule |
|---|---|
| Cast PUT | Taken from disk, never from the client (as `sharedVoiceId`, `preserve-cast-voices.ts`). A stale tab cannot forge it |
| Re-analysis, reparse | Add to `PRESERVED_VOICE_FIELDS` (`merge-analysis-cast.ts:17`) |
| Analyzer | Add to `characterSchema` and to `APP_OWNED_CHARACTER_FIELDS` in `handoff/schemas.ts`, so a model is never asked for it |
| OpenAPI, browser | Read-only field; kept when an answer is merged into a row (`cast-slice.ts:11-69`, and the server's list at `preserve-cast-voices.ts:173`) |
| Merged or renamed id | `from` and `matchedFrom` keep the old id together, so they still match. The character is found through the id history |
| Restored or copied book | Travels inside `cast.json`. A copy of a book gets new uuids (plan 316), so those values are hers |

**`byHand` on a link that was there already.** The server that gives such a link its first mark also writes `matchedFrom.byHand: true`. Reason: an old hand link has no flag, and the automatic match leaves it alone because it has no mark. (A link that a cast save makes for the first time is marked but is not `byHand`.) Without this the first cast save would give it a mark, and the next match would undo it. The flag stops the match only: an analysis still removes such a link when it is out of date (part 4, "Which links an analysis removes"). `byHand` is taken from disk in a cast save while the link is the same.

**A guard test** (`linked-voice.guard.test.ts`), in the style of `cast-lock.guard.test.ts`, counts per file the writes of `voiceUuid`, `overrideTtsVoices`, `ttsEngine`, `voiceStyle` and `matchedFrom` in `server/src`, and whole rows or lists put into a cast. Every file with such a write is listed with its count and a reason, and a changed count fails.

### 3. The follow step

The new file is `server/src/routes/voice-follow.ts`, not in `workspace/`: it needs functions of `qwen-voice.ts`.

```ts
/** After X's own write has landed. `before` / `after`: her row around that write. */
followChange(p: { bookId; characterId; before: Row; after: Row; ... }): Promise<{ moved: Named[]; kept: Named[]; failed: Failed[] }>
/** "Only this book": before X's write. Throws when a follower could not be written. */
keepFollowers(p: { bookId; characterId; row: Row }): Promise<Named[]>
```

The answer is `followers: { moved, kept, failed }` (`VoiceFollowers`): `moved` means what she plays changed, `kept` is a follower who plays the same and is locked, has a voice of her own or is held back by the language rule, and `failed` says with `canRetry` whether the same action again can move her. A follower in an unconfirmed book is in no list. Before X's write a route calls `findFollowers`, which is `lookUpFollowers` (reads) and `prepareFollowers` (writes the marks), with the last-voice question between the two. A confirmed cast runs `followConfirm`. A design leaves a follower with her own Kokoro voice alone: her empty Qwen slot is not filled, and she counts as `kept`.

**`followChange`** goes down the link chain, nearest book first, one book at a time: `withBookOp`, `withCastLock`, read Y, read the row she links to, write Y. X's values are read again under Y's lock, so of two changes at once the later step always sees the newest voice.

For each value on Y:

| Y's value | X has a value now | X had one and the user removed it |
|---|---|---|
| lent (by the mark, or `oldLent(Y, before)`) | X's | removed |
| her own | stays | stays |
| none | X's; for the engine see part 2, "The engine after a link" | – |

- **X has a clone now:** clones are never lent. Y keeps what she has.
- **Y's or X's book is not confirmed:** only the mark is written, so `oldLent` need not be asked later. No voice changes.
- **Y is locked, or declined X's book:** not touched. A locked Y with nothing stored is the exception, below.
- **Y did not change:** the branch below her is not visited.
- **Y could not be written:** the branch stops there. The answer names the book. She keeps her old voice, safe by part 1.

**A follower with nothing stored** on her row plays X's voice through the link, so she changes at the moment X changes. When she must not change (her or X's book is not confirmed, or she is locked), the lookup before X's write stores what she plays: lent for the first two, her own for a locked row. `followChange` answers `moved`, `kept` and `failed`, and its caller says when the user cleared the voice.

**The follow step and `voiceId`.** `takeFromLink` leaves the `voiceId` to its caller. Whoever writes a link or a follower sets it to the link id of the character she is linked to, in the same write, and a still valid own-voice mark moves with it. And when a voice of her own stays although the new character, or one above him, plays the same file, she gets a copy with a uuid of her own at once: otherwise the group move would take them for one group.

**So that a second try works, the marks are written first.** An unmarked follower is recognised by the file she shares with X (`oldLent`). After X has moved, that proof is gone. So before X's write, `followChange`'s lookup writes the mark on every follower that `oldLent` recognises. It is best effort: a failure does not stop X. The answer says "Try again" only for a follower who has her mark. For one who has none it says that she keeps her voice.

**`keepFollowers`** makes the values of the direct followers their own (`ownValue`), stores the voice if nothing was stored, and sets `ownVoiceId`. A My voice is stored as the whole slot, with its `libraryUuid`, and never as a copy: a redesign writes `qwen-<libraryUuid>` in place (`voice-library.ts:409-425`) and so reaches her (decision 10). Their followers go on following them. A follower with nothing stored keeps a voice without a uuid as a copy with a uuid of its own. Otherwise no copy is made: part 1 makes one if somebody writes K. It runs *before* X's write, and if it fails X is not changed. If the process stops in between, the followers have the same sound as before.

**When a cast is confirmed**, `PUT /state` runs the same step after its own locks are released: each linked row of the book takes the present values of the character it is linked to where hers are lent, then the followers of the book's rows are visited. It never removes a voice: after an Auto on X she keeps hers (decision 11).

**A stored voice is removed only when the user clears it**: Auto, removing a My voice, or a hand link to a character without a voice. A save, a confirm, an analysis or the automatic match never removes one because the other row has none. The one exception is a lent voice when the two books now have different languages (decision 16).

**Running designs and waiting previews.** For X and for every follower that takes the new voice, the running design is discarded and the previews are dropped (`dropStagedPreviews(oldKey, rows)`), as `cast-copy-voice.ts` does. Dropping the previews matters: `keysAreIsolationCopies` would otherwise carry a preview onto the target's file when that file happens to be a copy of K. A running design needs nothing new: its key no longer matches and the landing throws `DesignVoiceChangedError` (owner decision noted at `qwen-voice.ts:502`). `followMovedHolder` stays for part 1 only, where the voice is the same.

**Locks.** No new class. The caller must hold no `book-op`. `performCastMerge` always runs inside one, so its two callers (`cast-merge.ts:543`, `cast-merge-suggestions.ts:129`) call the step after it. The books of the followers are looked up before X's write, for the repaired-book gate.

### 4. The actions

**The rule:** an action on one character writes her, and the characters that follow her. Nothing else. "All books" and the series rebaseline are the two actions for a whole series.

| Action | Request | X's row | Followers |
|---|---|---|---|
| Hand link | `link-prior` | `takeFromLink` from the target. Saves link, mark and voice in one write. Target has a clone: link saved, her values become her own. Target has no voice: lent values go | follow |
| Copy a designed voice | `copy-voice` | as today; all her own | follow |
| Pick, on a linked row | `PUT /voices/<her character id>/override`, `{ override, scope: 'book', bookId }`; asks first, see "The question for a pick" | "Only this book": her own. "Whole series": the linked group | "Only this book": keep, before the write. "Whole series": in the group |
| Auto, on a linked row | same, `override: null` | back to the linked character's present voice, all lent. None if that character has none | follow |
| Pick or Auto, row not linked | as today | as today. The uuid stays; when a row outside her group is on the file, her next design moves her off it first (`heldOutside`) | follow |
| Save after a design, linked row with a voice of her own | `scope: 'series'`, her character id and the voice she had when the drawer opened (built, #6609) | unchanged: the design already wrote her file | follow |
| Save after a design, voice lent or first design | the same request | the shared file changed, so all rows on it changed | – |
| Assign a My voice | as today | her own | follow |
| "Only this book" | as today | as today | keep, before the write |
| "All books in the series" | as today | see below | follow |
| Remove a My voice | as today | as Auto, for that voice | follow |
| Merge X into M | as today | M's row | X's followers follow M, if M has a voice |
| "Don't reuse" | as today | X keeps the voice she plays. When it came only through the link and nothing is stored on her, it is stored first, and then moves to her own file, as today. A clone is not copied. The rows that move along get `carryLent` | as today. Followers with nothing stored get her voice through her |

For a pick and Auto (task 7) the page sends `scope: 'book'` when the row has a `matchedFrom.bookId`, when `borrowsLink` holds (as today), or when her `voiceId` **names another character** and no `sharedVoiceId` names it. An id that names no other character (old casts with `v_wren` in every book) is a shared id and keeps the series write. It never sends a `voiceId` that can be Bob's.

**Series writes** (a pick or Save by voice id, "All books", the rebaseline) keep their walk, with two rules:

1. A pick or Save by voice id passes over a linked row with a value of her own, unless she is the row the write starts at. (Today only rows that `borrowsVoiceLink` are passed over, `voices.ts:727`; a row with the same id in every book is not.) "All books" and the rebaseline ask the user and write her too.
2. Afterwards, a written linked row's values are lent if the character she is linked to was written as well. Otherwise they are her own. So "All books" from a linked row keeps the whole chain together, as plan 312 says, and does not turn into a choice for one row.

**The question for a pick (decision 9).** The route answers 409 `confirm_needed` with `needs: ['series']` and `seriesBooks` when the row follows somebody, and at least one confirmed book above her in the chain would change. That is the answer `/assign` gives today (`voice-library.ts:2181-2215`). The page shows the two choices of plan 312 ("All books in the series", "Only this book"), taken out of `assign-library-voice.tsx:556-600` into a component both use. The second request carries `series: 'all'` or `'book'`. `'all'` writes the group "All books" writes, with the same list of what is left alone. If no book above her would change, there is no question and the value is her own. The question is also asked when her own book is not confirmed. The answer carries a `seriesDigest`, which `'all'` sends back; a list that changed is asked again. `'all'` also writes the rows that already play the pick, and skips a locked linked row other than hers. A pick on the topmost character asks nothing: her followers move along (decision 2).

The same doubt exists nowhere else in the drawer:

| Other change | Why there is no question |
|---|---|
| Auto on a linked row | only she changes: she goes back to the voice of the character she follows |
| Design and Save | a lent voice is one file for all (decision 5); a voice of her own reaches only her |
| Copy a voice | writes her row only, on main too |
| Assign a My voice | asks already |
| Remove a My voice | as Auto |
| Hand link | names the character she follows |

A pick leaves the designed slot on the row, so the last-voice question of part 5 never comes together with this one.

**Deleting a My voice (decision 10).** The check before the delete (`scanLibraryVoiceUsage`, `voice-library-usage.ts`) covers every book with a cast, confirmed or not, and the books that wait to be analysed again. It lists each row with the entry's `libraryUuid`, and each row whose `voiceUuid` is the entry's and whose Qwen slot has no other `libraryUuid`, or who has no Qwen slot but a link. The clearing after a yes reaches the same rows. It also lists, marked `viaLink`, a character who has nothing of the voice on her own row but plays it through her link, over any number of links, as a render resolves it; nothing on her is changed. The yes names the list (`usageDigest`): if the list has changed, the server asks again. A book that cannot be read refuses the delete, because its users are not known. A confirmed book without `cast.json` that shows it was analysed refuses too: an analysis cache, a list of lines (empty or not), an id history or a waiting file. A confirmed book with none of them is taken to have no users (#7027): it is what a book imported from an old backup looks like. **Limit:** a book without an analysis cache can look the same while its files are not there. Such books are one restored from a full backup as the only copy, a sample book, and any book in a library copied or synced without `.analysis-cache`. Where such a book has no `manuscript-edits.json`, a missing `cast.json` alone is enough: a delete made then erases a voice the book uses, and the voice cannot be brought back. An unconfirmed book whose `cast.json` is hidden at both looks is also read as having no users, as before. A confirmed book with a waiting file, no `cast.json` and no analysis cache (a restored snapshot or backup, or a re-parse) is read from the waiting file. A folder with a manuscript that gives no book state at either look (#7037) is read anyway, its cast looked at twice around the wait the books share: it refuses when its cast or waiting file uses the voice, or, when neither can be read, when it shows it was analysed (an `audio` folder that cannot be listed counts). The refusal says how to get out, by what the library shows for the folder: with a `state.json` or its backup there ("State unreadable"), import the book again and delete the damaged one; with neither ("Not set up"), delete that row. A folder with no manuscript the library lists is no book, or what a delete left, and blocks nothing. A `null` row in a cast is skipped.

**A link id is not a shared identity.** Before this plan the series rebaseline found Wren's group by the write key (`inGroup` in `series-voice-group.ts`: equal link ids were enough). When Wren's `voiceId` was `bob`, Bob was in her group. He got her voice, and a later design of Wren replaced what he played. "All books" had the same rule in `assignGroup.membership`. Both use one function now, `samePerson` in the new file `same-person.ts`. (A file of its own: `voice-uuid-fork.ts` needs it too, and `series-voice-group.ts` already imports that one.) The re-voice window has the same rule in `src/lib/same-person.ts`.

Two rows are the **same person** when neither is marked "Not the same character" and one of these holds:

| | |
|---|---|
| 1 | a common name or alias (never for the narrator and the two "unknown" rows), as today |
| 2 | one is in the other's link chain (`matchedFrom` with a book and a character id), or their chains meet: both lead to the same third character (owner decision, 2026-12-29, PR #6738). For the second half, none of the rows it joins, the two, the third and those between, is the narrator or an "unknown" row, no two of them are marked "Not the same character", and a link to a book or voice a row declined with "Don't reuse" does not count. A chain ends at a book that cannot be read |
| 3 | equal link ids **and** the same character id: the same row in another book |
| 4 | equal link ids, and they share on purpose: each of the two has `sharedVoiceId` equal to `voiceId`, or is the character with that id |
| 5 | equal link ids, and the other row has the own-voice mark and its link id is the re-voiced character's **own id**: Sparrow once left a share with Wren (#6283), and a rebaseline puts her back |

Equal link ids alone are not enough any more. That is decision 7. "Don't reuse" keeps rows apart as today: `declineApart` stays outside of this function. One change for the rebaseline: "Not the same character" now also counts for rows with equal link ids, as it does in "All books" today.

**The key the group gets** (`seriesGroupKey`, `series-voice-group.ts`). The key is the **source's** link id, as today. If a row **outside** the group has that link id, the key is the own id of the topmost character of the source's link chain (herself when she has no link) instead. So Wren with `voiceId: bob` gets `wren` when Bob is outside, and `bob` stays when Bob is in the group (rows 55 and 56). When the topmost character's own id **is** the link id, both answers are that id, so an outsider stays on the same link id and only the file rule below keeps her voice apart.

**A file that a row outside the group renders** is not shared with the group. (The check reads the rows in `cast.json`; a row that waits for its analysis is not seen.) The rebaseline takes a copy first (#6592's way). "All books" (`sharedIdentity`, `assign-series-all.ts`) keeps the picked row's uuid only when the picked row does not borrow it, it is not a "Don't reuse" or My voices uuid, and no row the write leaves alone renders its file; otherwise the group gets a new uuid. A row that already plays the library voice and keeps a designed Qwen slot gets a copy of her file (`copyKeptDesigns`) when the group's uuid is new, or when it is the picked row's and her file is another one: one file per uuid.

**The mint of a first uuid follows the same rule (#6776).** It stamps another row on the link id only when that row is not a stranger by the rule for a design ("Which rows a write that starts at one row leaves out", part 4) and is the same person (`strangerToOrigin`). That holds for the walk over the series, for the row's own book, for a mint that takes the uuid of one made at the same time, and for a book whose cast is not confirmed.

**A mint with no voice to copy takes an unfinished uuid (#6901).** A first design that failed to save, or a crash there, leaves its row on a uuid with no file. The next mint of that person in another book of the series takes that uuid instead of a new one (`takeUnfinishedUuid`, `qwen-voice.ts`), and the landing shares the design as any first design. Not a uuid that a row kept apart is on (another person, a "Don't reuse" mark or record, "Not the same character", a clone, a My voices voice), not one from a book whose cast is not confirmed, and none while one of the person's uuids has a voice file (two looks). Of several unfinished uuids, the first in sort order. Books already split into two voices with files stay split. When another book of the series stays locked for more than 10 s, the design continues on its own uuid, so the series can still end on two voices. A uuid that a row's Qwen slot names (`qwen-<uuid>`) counts as one with a voice, even while its file is missing.

**One voice per language (#7011, owner decision).** A designed voice has one language in its file, so a design, the first or a later one, is shared only with books of the series in the same language. Two books differ only when both `state.json` files name a language and the two are not equal after `normaliseBookLanguage` (`differentLanguage`, `voice-uuid-fork.ts`): "en", "EN" and "en-US" are one, and a book with no language shares as before. A ready-made voice, a clone, a My voice, Auto and the link pass at analysis do not ask.

- **Who gets a new voice.** `otherLanguageThan` (`series-voice-group.ts`) stands beside `apartFromOrigin` and `strangerToOrigin` in the mint's walk, in the wait for another mint, in `takeUnfinishedUuid`, `shareFirstDesign`, the save of an emotion, the drawer's Save and the rebaseline, the last two only for a designed voice (the rebaseline: the source's own). A book whose `state.json` does not read is left out as well.
- **Who keeps the old one.** In a library from before, rows of two languages can be on one file. `planVoiceGroups` answers the rows of each other language as one more group of `holders`, so the landing moves them to one copy per language with their emotions, by the same steps as a left-behind group. When the writer has no `voiceUuid`, the key is only `qwen-<id>`, which two series can use for two different people, so the group and its copy are per language and series (a standalone book by itself), and the series is in the group's id (`languageGroupId`, #7060). Rows of two series in the writer's own language stay on that name. A row with a voice of her own takes only the followers of her language to a copy; the others stay on the file. A book of another language with no book id refuses the design. Only a row that has the voice counts, by a Qwen slot or a `voiceUuid` (`isOnStorageKey`): on a voice from before ids the key is `qwen-<id>`, which every voiceless row with that id has too, `narrator` in any book. The copy is an ordinary voice when the one it was made from is, so a later design of that language still reaches a book added since; the copy of a voice that is recorded as kept apart stays recorded.
- **A linked row with no slot** has no file of her own, and would change with the row she is linked to. `keepLinkedVoices` gives her the slot her link gives her now, just before the design lands; then she is one of the rows above. While the book she is linked to waits to be analysed again, the link gives her no voice, so there is none to keep and she takes what that book has afterwards.
- **A link that passes through a book of another language** still ties the books on both sides together: a row of that language on a voice of its own is passed over (`pastOtherLanguage`), and leaves nobody behind.
- **Followers (#6391).** A row linked by hand takes the voice completely, in any language: the user chose it. A follower in a book of another language than X's (`differentLanguage`) does not move along when X's change gives her another **designed** Qwen file, by a design, a relink, a copy or "all books": she keeps everything she plays, counts as `kept`, and the rows below her stay with her. Where nothing was stored on her, it is stored before X's write, lent. A ready-made voice, a My voice and a clear reach her like any follower.
- **Known limits.**
  - A linked row with no slot whose source has no voice yet hears the source's first design through the link, in any language. She has no voice to keep, and gets her own when she is designed.
  - Two languages on one file designed at the same moment: one of the two can be refused once ("This character's voice changed while it was being designed"). Nothing is lost, and a second try works.
- **The re-voice window keeps a design to its language (#7053).** A design speaks the language of the book the save takes it from, the source's or a holder row's (#6604), taking a holder of the source's language first; for a book with no language set it is that of the other rows on the voice, and failing those the source's. The window carries a design only onto a row of that language, and it names and marks only books the save writes. The save writes no book of another language, and refuses a source of one. A linked character of another language still follows the book that is written, on that row or another, unless a new design first leaves her on the voice she has or another ticked row writes her: the row names her book, and her too when her name differs, and the message after Approve says linked characters follow, naming no book (#7100).

**A design does not give her voice to Bob either.** Wren carries `voiceId: bob`, and Bob in another book has no voice. Two places write him: the save after the design (`single-design.ts:189-199`, `cast-design.ts:804`, by `voiceId ?? id`) and the sharing of a first design (`shareFirstDesign`, `qwen-voice.ts:2652`, by link id). Both pass over a row that is not the same person, and write the others: the same Wren in a third book changes along. *The `shareFirstDesign` half is built, with #6597: without it a design of Wren and then one of Bob wrote the same file, and her voice was lost. The save is built (#6609), see below.*

**The save of a Qwen voice, row by row (#6609, built).** One test on the server, `notWrittenWith` (`series-voice-group.ts`), for the save after a design and for the drawer's Save. The page does not judge. It sends the character id and `voiceBefore`, the Qwen voice the drawer opened her with (null for none), because a design or an assigned voice has replaced it by then. The tab remembers that voice until a series save has worked (`voice-before.ts`), so a Save after a failed one, or after a change in a drawer that was closed since, still names it. A row that opens with a voice the tab did not give it, or with another link, starts afresh; so does a page that was loaded again. The test is asked for every row with the voice id, on the row as read under its cast lock:

| The changed character | Not written |
|---|---|
| is not linked, or had no voice | a row that is not the same person (`samePerson`) |
| is linked and had a voice, her own or one that came through the link | a row that is not the same person; a row that plays another Qwen voice, its own or through its link; a row without a voice that only her link makes the same person |

The clone check before the write asks the same, so a clone on a stranger does not stop it. A book none of whose rows changed is not rewritten. A request that does not name the character goes by voice id as before, and so does a pick or Auto by voice id on a row that is not linked and whose voice id names nobody else; otherwise the page sends `scope: 'book'` (part 4).

**What the mark changes here.** A voice of her own (by the mark) is not written to the characters above her in her link chain. Her followers get the new voice through the mark, so for them the page's memory no longer matters. `voice-before.ts` stays: it names the file that the same character **without a link** is still on, and no mark can say that.

**Which rows a write that starts at one row leaves out.** One rule, and one definition of "a voice of her own", for a pick, an Auto, a design, the save of a designed voice, the uuid mint, a shared first design and the look-up of the followers. Row 11 (a hand link) is not one of these: there an equal ready-made voice or My voice is still her own.

- **Two things to keep apart.** "A voice **on the row**": anything stored there, a slot of any engine or a designed voice that is not saved yet. "The voice **she plays**": the one of these that a render uses (`castAsRendered`, and `playingEngine` in `linked-voice.ts`; export it). A row can play her own Kokoro voice while a Qwen voice from her link sits behind it, unheard: a **filled gap**.
- **A voice of her own**, the one definition for every write. A row with **no link**: the own-voice mark names her own id (`ownVoiceId` = `voiceId` = her id) and there is a voice on the row. A row with a **link and a `linkedVoice` mark** for it: a voice on the row that `lentOf` does not call lent. `ownVoiceId` says nothing there: `readRowForDesign` takes it off when she is designed. A row with a **link and no mark** (an old one): the voice she plays is compared with the voice the character she is linked to had for that engine **before** the action; the same designed file, the same ready-made voice or the same `libraryUuid` is lent, a different one is her own. Two exceptions (`lentByPlay`): a design leaves an unmarked row on a designed voice as it counted before, and a row that shares a designed voice on purpose (`sharedVoiceId`, with that character on the same file) still changes with that character, also for a pick.
- **Her head** is the first row, going up the links from her and starting with herself, that has a voice of its own. None has: the topmost row.
- **Two rows are strangers** when their heads differ and at least one of the two heads has a voice of its own.
- **For a design** two things are different. (1) **The row it starts at:** her head is the first row going up, starting with herself, that has **the voice she plays** as its own. That head counts as having a Qwen voice of its own too, whatever is in its slot. She plays no stored voice: go by her Qwen slot. (2) **The other row:** look at her Qwen slot first; on a linked row with a Qwen slot only that slot decides whether she has a voice of her own. The same head by that count: not strangers. Otherwise the points above decide, with every engine.

Examples: Y with a lent voice follows a kept X: head X, so a write that starts at O leaves both. Y2 -> Y (own voice) -> Bob: Y2 and Y belong together, Bob does not. X has a Kokoro voice of her own, which she plays, and a filled gap from Bob: a pick for Bob leaves her alone; a design of Bob's voice reaches her Qwen slot; a design that starts at **her**, or at Y who follows her, does not reach Bob. X has a Kokoro voice of her own but plays the Qwen voice Bob lent her: a design that starts at her reaches Bob.

What follows for a **design** (part 2, and decision 13): one on a voice that she plays through the link changes the other as well. One on a character who plays a voice of her own, while her Qwen slot was only filled from the other, gets a new uuid, is her own, and leaves his row and file alone. A write that starts at him still fills her slot, without changing her engine. In a book whose cast is not confirmed the character above cannot change, so the designed voice is her own. Another row of that book that is linked to the same character and was on the same voice goes with her, as one person, and has it as its own too. They stay together at the next design as long as no other book is on their file. On a lent My voice the design makes a new file and the library's file stays. The character whose own voice it was may have another voice id by then (she was linked to somebody else since): the Save writes her too (`lendersOfOldVoice`), and goes by the voice the starting row had before.

**The own-voice mark goes with the last voice** of a row without a link, when it names her own id (Auto, a My voice taken away): she is back in the series. Her `voiceUuid` goes with it.

"All books" and the series rebaseline go by `samePerson` as before: the user chose the whole series. The own-voice mark is set by the keep step, by `dropLink` and by the automatic match when it moves a link; it moves along when her `voiceId` changes; and the group move before a voice file is overwritten (`movedMember`) keeps a mark that names the row's **own** id, together with the `voiceId`, while a mark on another id goes, as today.

**Same character again.** `takeFromLink` as for any target: lent values become that character's present ones, own values stay. The way back from a voice of her own is Auto.

**Locked row:** the link is not saved, as today. **`tuned` row:** can be linked now. Today it is refused (#3842), because a link would have replaced her voice. With the mark it cannot.

**Linking to a book she declined** goes through `takeFromLink` like every link, together with the rows of her book that moved with her. The follow step replaces the route's own follower move and rollback (`cast-link-prior.ts`).

Decision 18: on such a link her designed Qwen voice counts as lent. Her followers, and the rows of her book that moved with her, go back with her as today.

**An untouched copy (decision 19).** When "Don't reuse" makes a copy, the record of the new uuid (`separated-voices.ts`) also gets the SHA-256 of the copied `.pt`, and the name of each ready-made or My voice she then had only through the link. On a hand link, a row with no link whose Qwen file still has that hash plays an untouched copy: its Qwen voice counts as lent, and so does a slot that still has the recorded name. A design changes the file, so it is hers from then on. No record of a copy (a separation made before this), or a file that cannot be read: her own, as in every other doubt.

**The automatic match** (a cast save in which a row's link changed). What she plays through the old link is stored first, all of it is her own from then on, with the own-voice mark, and only then does the link move. The new mark is `{ from }`; only a gap that the new character fills is lent. With no voice at all she takes the new character's, lent. **Not a move:** the new character is the same person as the old one and has the same voice: that voice stays lent, with the new `from` (decision 5). `lastUse` is not asked. It must not undo a hand link, which it does today on every visit to the confirm step: `link-prior` and `cast-add-from-roster.ts` write `matchedFrom.byHand: true`, and `applyVoiceMatches`, the cast save and the link pass of `series-reuse-link.ts` leave such a row alone. The match and the cast save also leave a row with a full link and no mark alone, because old hand links have no flag; the server that gives such a link its first mark writes `byHand: true` (part 2). The link pass never touches a row that has a link.

A row stays as it is on disk, old link and all, when the old or the new character or a My voices entry cannot be read, or her unsaved voice has no file.

**First link of an analysis.** The pass copies slot, engine, persona and uuid onto the row, and the mark names every one of them. A row that has a voice already keeps it, and the mark is `{ from }`. A voice without a uuid hangs on `voiceId`: such a row is not linked.

**Which links an analysis removes.** **Every** link that is out of date, also one made by hand and one from before this work, as today. `byHand` and a full link without a mark protect a row from the automatic match and the link pass, not from this clean-up.

**A cast save with an unchanged link** changes no voice. It fills empty values as today, and marks what it filled. An unmarked row gets its mark when `oldLent` holds. `castAsRendered` takes `borrowedVoice` from the mark, so the page shows the same after a reload. A linked row with no Qwen slot whose `voiceUuid` is neither the linked row's nor the mark's, and whose file is missing at the moment of the save, is left as it is. Today that save replaces her unsaved voice for good.

**#6591.** On a cast save, a Qwen slot with only a name, where that name is the lent slot's, is the lent slot: put it back whole, with `libraryUuid` and `provenance`.

**`clearStaleLink`** (`series-reuse-link.ts:237`) deletes the voice of a `reused` row today. It takes no voice any more: what she played only through the link is stored on her row first, then `dropLink` (part 1, "A link that is removed"). If the source cannot be read, the link stays until the next analysis.

**Different languages** (decision 16) are the one exception, and only when both languages are known and differ. The lent values go (by the mark, or `oldLent` for a row without one); her own stay, with the own-voice mark. A language that is not known is no difference: she keeps the voice.

### 5. The last character on a designed voice

`lastUse(leaving)` answers: which designed files would no row's slot name after this change? `leaving` is X and every follower who takes the new voice, now or when her book is confirmed. A follower who waits for the confirm is therefore no user of the old voice. A follower who **stays** is not in `leaving` and counts as a user: one with a voice of her own, a locked one, one kept by "Only this book", and after an Auto also one in an unconfirmed book (decision 11). Every other row counts as a user, also one in the reuse carryover. It is one library scan, the one the follower lookup already makes.

If there is such a file, the route changes nothing and answers **409 `last_voice`** with `{ books: n, unreadable? }`. The page asks: "No other character uses this voice. This changes 3 books. Change it anyway?" and sends `confirmLastVoice: true`. If a book could not be read, the first sentence is "Castwright could not read every book, so another character may use this voice."

**Never two questions in a row.** Where a question is asked already, `lastVoice: { books: n }` goes into that answer, its text adds the sentence, and its "yes" counts for both.

| Path | Can it drop the last use? | What happens |
|---|---|---|
| Auto, for one row or by voice id | yes, with or without followers | asks |
| Hand link | only if the lent voice is no longer used by its lender | asks |
| Copy a voice | yes | in the `voice_exists` question |
| Assign, "Only this book", "All books" | yes | in the replace question of plan 312; asked alone (`replace`) where there would be no question, also for an assign from the drawer or the My voices panel |
| Remove a My voice | no: a My voice is kept in the library | – |
| Pick a ready-made voice, also for the whole series | no: the Qwen slot stays on the row beside it | – |
| Save after a design | no: the row stays on its file | – |
| Series rebaseline | yes | in its own dialog; the second press confirms |
| Merge, and accepting a merge suggestion | yes: X's row goes | asks |
| Confirm | no: these followers were counted when X changed | – |
| Automatic match | no: what she played is stored as her own first | – |
| Link removed by an analysis | no: she keeps the voice. Different languages: yes | nothing: the voice is in the wrong language |
| Delete a book, "Start fresh" | yes | as today: the delete dialog is the question. Not changed here |
| A bundle overwrites a book | yes: its cast is replaced | as today: the overwrite question is the question. The base file stays on disk; its emotion versions go at the next start |
| Duplicate rows folded by an analysis | yes, when both have a designed voice | as today: nobody to ask. The base file stays on disk; its emotion versions go at the next start |

A base voice file is never deleted by any of these. What is lost is the way to it, and its emotion versions (`sweepOrphanVariantFiles`, `qwen-voice.ts:2444`).

### 6. What goes away

| Today | Replaced by |
|---|---|
| The five arms in `cast-link-prior.ts` (`shouldDenormaliseVoice`, `takesTargetUuid`, `copiedOtherSlots`, `linkedToTarget`, `rejoins`), `keepSourceVoice` for `tuned`, and the route's own follower move with its rollback | `takeFromLink`, `followChange` |
| `myVoiceLinkOf`, `isLentMyVoiceSlot` (`qwen-voice.ts`) with their two known gaps | Nothing: already removed by #6867, a My voice takes no emotion, lent or not |
| The `copied` and `sameLink` slots in `dropBorrowedVoices` (`cast-as-rendered.ts`) | the mark |
| the browser's own removal of lent voices on a link (`cast-slice.ts`) | the route's `castVoices` |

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
| 13 | lent A | automatic match to Bob; to Bob without a voice | A; A | own |
| 14 | linked by hand to Bob, and an old full link without a mark | automatic match to Wren | B | unchanged |
| 15 | persona generated by the app on a lent row | link to Bob | Bob's persona | lent |
| 16 | lent L | pick Kokoro, then Save with `qwen-L` | L, with `libraryUuid` | lent (#6591) |
| 17 | lent L | assign L to her | L | own: an emotion version is refused |
| 18 | own T, `reused`, link stale at analysis | – | T | own, no link, no `linkedVoice` |

**Actions made on Wren, who is linked to Bob, has a voice of her own and Bob's `voiceId`.** Bob is on B. Another Wren in a third book follows her; a fourth row has Bob's `voiceId` too.

| # | Action on Wren | Wren | Her follower | Bob and the fourth row |
|---|---|---|---|---|
| 19 | pick Kokoro P, where the pick question is not asked (with a confirmed character above her that would change, the question comes first: rows 65 and 66) | P | P | byte for byte unchanged |
| 20 | Auto | B, lent | B | unchanged |
| 21 | design, Keep, Save; also with a Bob who has **no** voice, and as her first design | the new voice | the new voice | unchanged, also B's bytes. A Bob without a voice still has none |
| 22 | 19 to 21 with a lent voice and the same id in every book | as above; 21 changes the shared file, so all rows on it change | | |

### Y

Y is on K with X. Z is on K without a link.

| # | Y | relink, copy, assign | Auto on X | preset pick | "Only this book" | X gets a clone |
|---|---|---|---|---|---|---|
| 23 | lent, confirmed | X's new voice | X's new voice, or none | the preset | K | K |
| 24 | no mark, on K; also with an old `sharedVoiceId` | as 23 | as 23 | as 23 | K | K |
| 25 | linked, nothing stored | as 23, through the link | as 23 | as 23 | K, stored now | K, stored now: a clone is never lent. A follower with nothing stored keeps a voice without a uuid as a copy with a uuid of its own |
| 26 | lent Qwen, own Kokoro pick | her Kokoro; new Qwen slot | her Kokoro | her Kokoro | her Kokoro; K | her Kokoro; K |
| 27 | locked on K; or own T; or declined X's book | unchanged | unchanged | unchanged | unchanged | unchanged |
| 28 | her book not confirmed | K; after confirm X's new voice | K, before and after confirm | K; after confirm the preset | K | K |
| 29 | X's book not confirmed | K; X's new voice after X's book is confirmed | K | K; the preset after X's book is confirmed | K | K |
| 30 | Y2, linked to Y | as Y | as Y | as Y | as Y, still follows Y | as Y |

| # | X | then | Y plays |
|---|---|---|---|
| 31 | X stays on K and is designed in place; Y's book not confirmed | – | X's new voice at once: the same file, **as on main today** |
| 32 | deleted with her book | design Z | K |
| 33 | reparse, "Replace manuscript" or "Start fresh", and her book is then analysed without her | design Z | K |
| 34 | link cleared by an analysis (`clearStaleLink`) | design Z | K, her own |
| 35 | folded into another row by an analysis | design Z | K |
| 36 | `cast-reject-orphan` ends the alias her link used, and the row behind it is not the same person as Y by name or id | design Z | K |
| 37 | a bundle overwrites her book, with another cast | design Z | K |
| 38 | merged into M by the user | design Z | M's voice; K if M has none |
| 39 | any of 32 to 38 | design **Y** | the new voice; Z and X unchanged |
| 40 | X links to Y, who follows X | design Z, then Auto on X | Y keeps a voice at each step |
| 40a | rows without a `voiceUuid`: X left; Y has the same id as Z and the same old key; also with the own-voice mark and no link; also Y and Z in one book | design Z | K's sound |
| 40b | X left; Y's own book has no `bookId` | design Z | refused, with the title; K unchanged |
| 40c | a normal chain with Z at the top: X links to Z, Y to X, all on K | design Z | Z's new voice, no copy: they are one person |

Row 33 is found through the carryover: while X waits there on K, Y still follows her. For 32 to 37 also run Y2, a second row linked to X (both on one copy afterwards), an emotion version of Z, and Y's book not confirmed.

### The rebaseline and Bob

Wren's `voiceId` is `bob` in states 51 to 56. In row 57 she has her own id as link id, and Sparrow's link id is Wren's. After the rebaseline of Wren, design her once more. Bob's row and Bob's file are byte for byte the same each time.

| # | State | Told apart by |
|---|---|---|
| 51 | (a) Wren has the own-voice mark; Bob is in another book | the mark: she left that share |
| 52 | (b) Wren has the own-voice mark and a full link to an earlier Wren; Bob is in her book | the link: it names the earlier Wren, who **is** re-voiced with her |
| 53 | (c) no mark, no link; Bob is in another book, on another file | different files: they share nothing |
| 54 | (c) the same, both on the identical file | nothing. Bob keeps his (decision 7) |
| 55 | `sharedVoiceId: bob` on Wren | shares on purpose: Bob changes with her, as today |
| 56 | full link from Wren to Bob | linked: Bob changes with her, as with "All books" |
| 57 | Sparrow left a share with Wren (#6283); rebaseline of Wren | Sparrow is put back, as today |
| 58 | row 53 and 54, with a pick, Auto and Save in the drawer instead | the request names Wren's own id: Bob unchanged |

Rows 51 to 57 run twice: through the rebaseline, and through "All books" of a My voice.

### A book in the middle is missing

One, Two and Three are linked upward, all named Wren, all on K. Bob in Four is on K without a link.

| # | Two | Then | Three |
|---|---|---|---|
| 59 | deleted | design One | One's new voice, no copy |
| 60 | waits in the carryover | design One | One's new voice, no copy |
| 61 | deleted | design Three | One changes with her |
| 62 | deleted, and One is on another file | design Bob | K |
| 63 | there, on another file | design One | K, although the names are equal |
| 64 | deleted; One has the own-voice mark, or no common name | design One | K |
| 72 | linked to One, and re-voiced while One was not confirmed or could not be read, so One stays on K. Three has no link and went along | design Two, or Three | Two and Three on one voice, also once One is confirmed or repaired; One keeps K |
| 73 | linked to One, who is on another file. Three is linked to Two, with the `voiceUuid` of K but no Qwen slot (between a design and its Save, or after her slot was cleared) | design Two | Two alone gets the new voice. Three still plays K, but a row without a slot is in no left-behind group, so a design of somebody else on K reaches her, as before; K stays as it was. While One is still on K, and Two has a "Don't reuse" mark or a voice of her own, a first design or Keep can be refused once |

### The pick, and My voices

| # | Start | Action | Result |
|---|---|---|---|
| 65 | Three follows Two and One | pick P for Three, "All books in the series" | P in One, Two and Three, all lent below One |
| 66 | the same, and Four follows Three | pick P, "Only this book" | P in Three, her own; One, Two **and Four** keep theirs |
| 67 | the same | pick P, then cancel the question | every cast byte for byte as before |
| 68 | One and Two already play P; or Three follows nobody | pick P for Three | no question |
| 69 | Three was kept on My voice L; Two moved on | redesign L in My voices | Three plays the new L; her row is unchanged |
| 70 | the same, Three's book not confirmed | delete L | asks, and lists Three. Without a yes nothing changes |
| 71 | a row whose `voiceUuid` is L and whose slot has only a name | delete L | asks, and lists it |
| 74 | Three is linked to Two, who is linked to One, who is on L; Two and Three have no slot | delete L | asks, and lists all three, Two and Three as "through her link". After a yes only One's row is changed |
| 75 | the list has changed since it was shown | delete L with the yes to the old list | asks again with the new list; nothing changes |
| 76 | a confirmed book's cast is missing or damaged, or a file is busy | delete L | refuses, names the book and says what to do; nothing changes |

### A link that is removed or moved

| # | Start | Action | Result |
|---|---|---|---|
| 77 | Wren has only a lent designed voice K that Bob still uses; an analysis removes the link | design Bob; or design Wren | Wren plays K, Bob the new voice; or Wren the new voice, Bob K |
| 78 | the same with a lent My voice, or a lent ready-made voice | pick, Auto, or a design and its save on the other, with the same id and name in both books | unchanged |
| 79 | Wren has a lent voice K, or a lent and one of her own; the languages of the two books now differ | an analysis | K is gone, her own voice stays; Bob unchanged |
| 80 | after 13 | design Wren's old source, Bob or her | only the designed one changes |

### Stops and failures

| # | What fails | Expected |
|---|---|---|
| 41 | The process stops after X's write | Y and Y2 on K, safe from Z. The same action again moves them |
| 42 | It stops after Y, before Y2 | Y on the new voice, Y2 on K and safe: Y is no longer on K, so Y2 is left behind |
| 43 | It stops after `keepFollowers`, before X's write | all sound as before |
| 44 | It stops inside a group move (Y2 on the copy, Y on K) | the next write to K finishes the move, by the existing record |
| 45 | Y's cast cannot be written, or her lock times out | X changed; the answer names the book, without a path. The same action again moves Y, also when she had no mark before |
| 46 | "Only this book", and a follower cannot be written | nothing changed on X; a sentence names the book |
| 47 | A series book cannot be read | X's change goes through. A design of Z is refused, with the title, as today |
| 48 | Two changes of X at once | Y ends on the voice X ends on |
| 49 | A design of X or Y is running, or a preview waits, during a relink | design discarded, preview gone; the target's file has the same bytes |
| 50 | `last_voice` is answered and not confirmed | every file and every cast byte for byte as before |

**History.** Rows 1, 10, 23, 24 and 28 again after each of: a series rebaseline; "Don't reuse" and linking again; one cast save from a page loaded before the change; a design of X in place; "Only this book" on X, then X back on K.

## Tasks

All tasks are built; this is the order they were planned in. Test first, one commit each. Start after #6592 is on main. Each task turns its own rows green; no failing test is left for a later task.

**Order.**

| Step | Tasks | In parallel? |
|---|---|---|
| PR 1 | 1 and 8b, in this order. `Closes #6597` | ships alone. Everything else waits for it |
| PR 2 | 2 | yes: PR 2, 3 and 4 share no source file |
| PR 3 | 3 | yes |
| PR 4 | 11 | yes |
| PR 5 | 4, 5, 6, 7, 8, 9, 10, in this order | no: they build on each other and share `voices.ts`, `cast-link-prior.ts` and the dialog. Needs PR 2, 3 and 4 |

**PR 1 adds no split that nobody decided.** Task 1 moves a row onto a copy only when another character is about to overwrite her file; on main she gets the wrong voice at that moment. Rows that change together on main because they are linked still do. `dropLink` would separate rows, so it is in task 4. Task 8b separates one kind of row, and that is decision 7.

| # | Task | Files | Done when |
|---|---|---|---|
| 1 | **Protection.** Part 1 without `dropLink`. First the failing test of #6597. `samePerson` is written here, because "the source is gone" needs it | `voice-uuid-fork.ts`, `qwen-voice.ts`, `same-person.ts` (new) | Rows 32 to 37, 39, 40a to 40c, 42, 44, 47, 59 to 64 and 72, from casts written by hand: X on another file, on a My voice, without a slot but with the old uuid, without anything; row gone; cast gone; book gone; Y alone and with Y2; Y not confirmed; two rows of one departed character end on **one** copy; an emotion version; a kept row whose mark names her own id; X, Y and Y2 re-voiced together before X leaves; a row that shares with Z on purpose and changes with Z; a row with a cloned slot is left alone; a new group between the scan and the landing. #6597: a kept row and a left-behind row in the carryover, and an analysis afterwards that finds the moved voice. Counter-tests: X still on K and designed changes Y with no copy, and the other way round; row 31; same-id rows without a uuid end on one uuid, also when two books are designed at once (#4072). The existing tests pass unchanged, except the scan count at `own-voice-design-moves.test.ts` (1 becomes 3) and the type of `VoiceScan` in `voice-uuid-fork.test.ts` (it got fields). No new entry in `madge-cycles-allowlist.json` |
| 8b | **Who is one person.** `samePerson` in `inGroup` and in `assignGroup.membership`; the key the group gets | `series-voice-group.ts`, `voice-override-linked.ts`, `assign-series-all.ts`, `voice-library.ts` | Rows 51 to 57, one test per row through the rebaseline with the request the modal sends (`name: 'qwen-<uuid>'`, empty `failed`) and one through "All books", each followed by a design of Wren. `voice-override-linked.test.ts:223` ("still propagates by shared voiceId across differently-named rows") says the opposite of decision 7: turn it round. So does `voice-library.test.ts`, `the same person > by shared voice id` |
| 2 | **The mark: pure functions and the places it must survive.** No route uses it | `linked-voice.ts` (new), `handoff/schemas.ts`, `merge-analysis-cast.ts`, `preserve-cast-voices.ts`, `openapi.yaml`, `api-types.ts`, `cast-slice.ts` | Rows 1 to 12 on plain rows. A row with a mark comes unchanged through a PUT with a forged or missing mark, a re-analysis and a reparse. The analyzer grammar has neither `linkedVoice` nor `byHand` |
| 3 | **A write names the row.** The page: Pick and Auto on a linked row send `scope: 'book'` and her character id; Save names the character, and the server decides which rows it writes. The server: the save after a design and `shareFirstDesign` leave a Bob alone who is not the same person. **Built with #6597: the `shareFirstDesign` half**, with its tests in `qwen-voice.revoice-window.test.ts` ("the first design of a voice"). **Built with #6609: the save after a design and the drawer's Save.** Pick and Auto were built with task 7. Settled 2026-12-30: stays as it is. A row that kept its own ids at a series write of another engine (#6798) also keeps its `voiceId`, so a later pick by voice id passes over it. That is a change: before #6798 the write put every row on the opened row's `voiceId`, so the pick reached it too, but the row lost its Qwen voice. Sharing only the `voiceId` would leave rows of one id on two files for the next design | `profile-drawer.tsx`; `series-voice-group.ts`, `voices.ts`, `single-design.ts`, `cast-design.ts`, `qwen-voice.ts` (`shareFirstDesign` only) | Component tests on the exact request for linked/not linked, own/lent, `voiceId` of somebody else with and without `sharedVoiceId`. *(Save is decided on the server: `voice-save-reach.test.ts`.)* Through the routes: Bob and the fourth row unchanged in rows 19 to 21, **with a Bob who has no voice**, for a first design and a redesign, one by one and "Design full cast"; row 58. A first design still reaches a same-id row in another book |
| 11 | **Deleting a My voice asks** (decision 10) | `voice-library-usage.ts`, `voice-library.ts` | Rows 70, 71 and 74 to 76; the clearing after a yes reaches the same rows as the list; a book in the middle of a move still refuses |
| 4 | **Every writer keeps the mark.** Cast save, analysis link, `clearStaleLink`, `dropLink`, `carryLent` in the writers of `qwen-voice.ts` that move rows (`movedMember`, `separateVoiceLocked`, `carryStranded`, the uuid mints, `withRekeyedVariants`, `shareFirstDesign`, `persistSlot`), and in `withoutVoiceLink`, `withDeclineMark`, `storeLinkedVoice`, `shareKeptDesign`, `stampOwnRow`, the repair in `readRowForDesign` and `DELETE .../emotion-variant/:emotion`, the generated persona, #6591, `borrowedVoice` from the mark; the guard test. Every call of `takeFromLink` passes the engine context, and both rows as `castAsRendered` gives them. A row whose Qwen voice has no uuid gets one first: its file goes by `voiceId`, which the new link changes | `book-state.ts`, `cast-as-rendered.ts`, `series-reuse-link.ts`, `qwen-voice.ts`, `cast-design.ts` | Rows 15, 16, 18; a removed link, then a design of Z. "Don't reuse", a group move and a series mint keep lent values lent. A second save with nothing changed writes the same bytes. `copied` and `sameLink` are gone (`myVoiceLinkOf` and `isLentMyVoiceSlot` are already gone, #6867) |
| 5 | **Relink.** The route on `takeFromLink`; the automatic match as part 4 says; `byHand`; previews dropped; curated errors (`requestFailureMessageFs`); refused during an analysis of X's book. Both pass the engine context of the linked row's book, as in task 4 | `cast-link-prior.ts`, `cast-add-from-roster.ts`, `book-state.ts`, `cast-slice.ts`, `series-reuse-link.ts`, `layout.tsx`, `api.ts` | Rows 1 to 14 and 49 (X) through the route. The old expectations at `cast-decline-voice-link.test.ts:921-990` and `cast-link-prior.test.ts:387-493` say the new rules |
| 6 | **The follow step**, used by hand link, copy, merge and confirm; the marks written before X's write. The engine context is that of each follower's own book, as in task 4; `shown` is read before X's write, so that row 25 keeps K | `routes/voice-follow.ts` (new), `cast-link-prior.ts`, `cast-copy-voice.ts`, `cast-merge.ts`, `cast-merge-suggestions.ts`, `book-state.ts` | Rows 23 to 30 for relink and copy, 38, 40, 41, 45 with an unmarked Y and a second try, 48, 49 (Y). The route's own follower move is gone. The lock guards pass with no new exception |
| 7 | **Pick, Auto and series writes; the question for a pick** | `voices.ts`, `assign-voice-shared.ts`, `assign-series-books.ts`, `profile-drawer.tsx`, `assign-library-voice.tsx`, `openapi.yaml` | Rows 6, 19 to 22, 23 to 30 for these actions, 65 to 68 |
| 8 | **My voices and the rebaseline.** `keepFollowers`, "All books", remove. The dialog must no longer say that borrowers "follow the new voice" under "Only this book" | `voice-library.ts`, `voice-override-linked.ts`, `assign-library-voice.tsx` | Rows 17, 23 to 30 for these actions, 43, 46, 69; "All books" from a linked row, with the linked character in the series list and not in it. The rebaseline reaches a same-id row on a preset with no uuid |
| 9 | **The last voice** | the routes of section 5, their dialogs | Every line of that table, row 50, and that no path asks twice. A follower who waits for the confirm: relink asks, Auto does not. A locked or kept follower: no question |
| 10 | **Messages, browser test, records.** One line after a change: "Wren's voice also changed in Book Three.", "Wren keeps her voice in Book Three.", or "Wren's voice could not be changed in Book Three. Try again." (the last sentence only when a second try can work). Plans 310 and 312, both release notes, `INDEX.md`, the call-site count in `CLAUDE.md`, the on-box row on all three surfaces | cast flow files, `e2e/`, docs | Link by hand, reload, the drawer shows the new voice as the linked one; the pick question; one case at phone width. `check:onbox-register`, `check:plan-numbers`, `check:utf8` |

PR 1, 3 and 4 change what a user sees or hears. Each brings its own lines in the release notes.

## Invariants to preserve

- A write to a voice file changes the writer, the rows linked with her on that file, and rows that share it on purpose. Nobody else. (Two rows on one file with no link at all are #6585.)
- No relink, copy, pick, clear or assign writes or deletes a base voice file.
- A stored voice is removed only by a user's clear. The one exception is a lent voice when the two books now have different languages (decision 16).
- A request made on one character never names another character's voice id.
- A clone is never lent and never copied.
- `followChange` and `keepFollowers` are called with no `book-op` held, and take one book at a time.
- A row without a mark reads as it did before.

## Test plan

- Vitest, server: the state table as data, checked by file bytes, with the helpers of `server/src/routes/__test-helpers__/own-voice-write-paths.ts`. Write the expected letters by hand from this plan. A recorded result would only repeat the code.
- Vitest, frontend: the exact request of the drawer; `applyManualMatch`, `applyVoiceMatches`, the keep lists.
- Playwright: `e2e/linked-voice.spec.ts` (a hand link and a reload, the pick question, and the question at phone width).

**Checks by breaking the code.** Each must turn a test red. Undo it before the next.

| Break | Must fail |
|---|---|
| `leftBehind` always false / true | 32 to 37 / the counter-tests of task 1 |
| a key made by the mint counts as `newKey` again | 40a |
| the scan reads only `cast.json` / the move writes only `cast.json` | a source that waits on another file / #6597 |
| "the source is gone" always means left behind / asks for the name even when the source is there | 59 / 63 |
| the same-person row may itself be left behind | two rows of one departed character, both named Wren, and a design of Bob |
| rows of one departed character are separate groups | the "one copy" test of task 1 |
| `unmovableHolderBook` asks only for the mark | 40b |
| the second plan inside `land` is left out | the new group between scan and landing |
| a left-behind group without a uuid is always moved | the two designs at once (#4072) |
| equal link ids are enough again, in one of the two callers | 51 to 54 in that caller |
| `shareFirstDesign` keeps going by link id | 21 with a Bob without a voice, first design |
| the marks are not written before X's write | 45, second try |
| the delete check reads only confirmed books / only `libraryUuid` | 70 / 71 |
| it looks at the uuid of the linked row and not at her slot | X cleared with her old uuid |
| it stops at a linked row with no slot | Y2 → Y (nothing stored) → X on K |
| the group of one is skipped again | 39 with Y alone |
| a sharing row is not in the group of the one she shares with | re-voice, then the source leaves, then a design of either |
| a row of the same name with no link is not in the group | 72 |
| the exception for `sharedVoiceId` is left out / holds without the character being on K | a row that shares with Z on purpose changes with Z / X, Y, Y2 re-voiced together, then X leaves |
| `dropLink` sets no own-voice mark | the removed link (task 4) |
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

## Calls made in this plan

- A follower that could not be written is reported, not rolled back. X's change stands. A rollback across books was in the first draft and is not needed: her voice is safe either way.
- Linking by hand to a character without a voice takes the lent voice away. She then gets that character's first voice by herself. The automatic match does not do this.
- Picking the voice she already has does not make it her own. An assignment or a copy does.
- A first design on a linked row whose character has no voice is shared with that character, as today.
- A merge counts as a voice change for X's followers.
- A row that has **no** voice, carries only the same link id and has another name gets none from a rebaseline any more. Before, she got the series voice. She has nothing to lose, and one link brings the voice. (Decision 7 speaks of a row that has one.)
- A row linked to a book that cannot be read, on a file only "Don't reuse" gave out: main does not refuse that design (`refuseIfSeriesUnreadable`, `qwen-voice.ts:878`), and she changes with it, as today.
- Two rows left behind by the same departed character are one person and stay on one voice. A design of one changes both.
- A locked follower, or one in an unconfirmed book, gets no copy of a voice of her own on the file X moves to. Neither is touched by the follow step; no test covers a later design of that file.
- A character who links to X while X's change is on its way is not moved by that request. The same link again moves her.
- When the analysis job runs again over a row already in the cast, it does not link her: the link pass sees new rows only.
- The page does not read `linkKept`. When a cast save cannot read or copy the voice, the drawer shows the link as removed while disk keeps it.
- Two characters with different names who both name a third one are one person while that third row can be found (rule 2 of `samePerson`). Once it is deleted they are two people, although their links still name the same row, and a re-voice of one leaves the other. One link repairs it. This follows "the source is gone": a link to a row that is gone proves nothing.
- A re-voice can leave out a row that only counted through the source's share mark (rule 4): the design made for the re-voice puts the source on her own link id and drops the mark, so at Approve nothing on disk ties the two any more. A second re-voice takes the row along. To close this, the design would have to record the group it was made for.
- The re-voice window reads the links more simply than the server does. In rare states it does not name a row that a design changes: when a link has no `characterId`, or when two rows are one group only through a third row. Its table of shared states (`sharedFileStates` in `revoice-states.ts`) does not have these.
- An explicit `explicit` flag on the series pick (second comment on the issue) is not needed: no page sends a Qwen pick for a series any more except the Save after a design. "All books" and the rebaseline are the explicit choices, and both write name and uuid together.

## Ship notes

PR 1 (tasks 1 and 8b): PR #6799, which closes #6597.

PR 2 (task 2): PR #6832, which closes #6608. The mark, its functions and every place it has to survive.

PR 3 (task 3, the server half and the drawer's Save): PR #6861, which closes #6609.

PR 4 (task 11): PR #6851, which closes #6610.

PR 5 (tasks 4 to 10, Pick and Auto of task 3, and #6591): the pull request for #6391, from `feat/server-6391-relink-takes-voice`.
