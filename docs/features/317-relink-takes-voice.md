---
status: draft
shipped: null
owner: dudarenok-maker
issue: 6391
---

# 317 — A linked character takes the voice of the one she is linked to

> Status: draft (design only)
> Key files: `server/src/workspace/linked-voice.ts` (new), `server/src/workspace/voice-follow.ts` (new), `server/src/routes/cast-link-prior.ts`, `server/src/routes/cast-copy-voice.ts`, `server/src/routes/voices.ts`, `server/src/routes/voice-library.ts`, `server/src/routes/book-state.ts`, `server/src/tts/hydrate-reused-voice.ts`, `server/src/tts/cast-as-rendered.ts`, `src/store/cast-slice.ts`
> URL surface: the cast page and the character drawer
> OpenAPI ops: `POST /api/books/{bookId}/cast/link-prior`, `POST .../cast/{characterId}/copy-voice`, `PUT /api/voices/{voiceId}/override`, `POST` and `DELETE /api/voice-library/{voiceUuid}/assign`, `PUT /api/books/{bookId}/state`
> Issues: #6391, #6591. Builds on plans 310 and 312, and on #6429 and #6585.

## Benefit / Rationale

- **User:** linking Wren to another character gives her that character's voice, whole. When Wren changes voice in Book Two, the Wren linked to her in Book Three changes too, and nobody can write over a voice she was meant to keep.
- **Technical:** the server knows which voice values came from a link. Today it guesses from records left behind.
- **Architectural:** one function moves a character and the characters that follow her. Four guesses go away.

## Words used here

| Word | Meaning |
|---|---|
| **X** | The row the user changes. |
| **Y**, a follower | A row in another book whose `matchedFrom` names X, or names another follower of X. |
| **Z** | Another character on the same voice file, with no link to X. |
| **K** | The voice file X leaves. |
| **lent value** | A voice value on a row that came through the row's link. |
| **own value** | Any other voice value: designed, picked, assigned, copied, or of unknown origin. |

## Owner decisions this plan follows

1. A character linked by hand to someone else takes the new voice completely. Voices the user designed or picked for her stay hers. In casts from before this change, where the origin cannot be told, she keeps her voice.
2. A follower moves along when the character she follows changes voice by relink, copy or clear. "Only this book" and a voice chosen for the follower's book are the exceptions: she keeps her current voice as a copy nobody else can overwrite.
3. Characters sound the same across the series unless the user decides otherwise. Two linked rows on one file change together unless marked "Don't reuse". Nothing changes in an unconfirmed book until its cast is confirmed.
4. Losing the last copy of a voice is the worst outcome. A split can be repaired.

These replace older ones: "a re-point moves only the re-pointed row" and "a re-point always takes the target's voice, even over a designed one" (tests in `cast-decline-voice-link.test.ts:921-990`), and plan 312's "Only this book writes no other book".

## What happens today

Checked on main `490973940`. "Probe" means run through the real routes in a throwaway test (since deleted) with a fake voice engine. "Read" means read in the code only.

| Case | Today | How checked |
|---|---|---|
| Wren in Book Three is linked to Wren in Book One, saved, then linked to Bob in Book Two | She keeps Wren's Qwen file, Kokoro voice, engine and persona. Only `voiceId` becomes Bob's | Probe |
| X copies another voice; Y was on K with Z; then Z is designed | Y plays Z's new voice | Probe |
| The same with "Only this book" on X | Y plays Z's new voice | Probe |
| The same with Auto on X | X keeps the uuid of K with no slot. A later design of Z overwrites the file for X and Y | Probe |
| The same with a hand link of X (not tuned) | X loses `ownVoiceId` and keeps K. Z's design then reaches X and Y | Probe |
| The same with a preset pick on X, or a hand link of a tuned X | K is safe | Probe |
| X copies a voice; Y's book is saved again | Y stays on the old voice. Linking her to X again by hand gives her the new one | Probe |
| Auto on a linked row whose old uuid still has a file | The slot goes, the uuid stays. The page shows the linked voice, the render uses the old file | Shown and stored values by probe; the render rule read in `voice-mapping.ts:23` |
| Series pick of a voice, same-id row in another book on a preset, without a uuid | The row is skipped, and the answer is 204 | Probe |
| #6591: pick Kokoro, then the lent My voice again | The slot loses `libraryUuid` | Probe |

The cause of the first row: a cast save copies the linked voice onto the row (`denormaliseCastReusedVoices`, `book-state.ts:231`), and nothing says that it was a copy. Every later step takes it for her own.

## Design

### 1. The mark

A new field on a row in `cast.json`, written only by the server:

```ts
linkedVoice?: {
  from: { bookId: string; characterId: string };  // the link the values came through
  voiceUuid?: string;
  ttsEngine?: TtsEngine;
  voiceStyle?: string;
  slots?: Partial<Record<TtsEngine, { name?: string; libraryUuid?: string }>>;
}
```

**One rule reads it.** A value is lent when `from` names the row's current `matchedFrom` and the value on the row equals the value in the mark.

**One rule writes it.** A value that reaches a row because *another* row changed is lent. A value the user sets on the row itself is her own. So every writer goes through `linked-voice.ts`. A writer that changes a value and forgets the mark makes the row her own: no sound changes, but she stops following. A guard test (task 2) therefore fails on any new write of `voiceUuid` or `overrideTtsVoices` outside the listed places.

**Three states, no guessing:**

| On disk | Means |
|---|---|
| no `linkedVoice` | saved before this change, or not linked |
| `linkedVoice` with a value | that value is lent |
| `linkedVoice` without that value, and the row has one | the value is known to be her own |

A slot counts by `name` and `libraryUuid`. Its `variants` are not part of the comparison: a variant designed on a lent voice sits beside the shared file and does not make the voice hers.

`voiceId` is not in the mark. It is the link's own id and moves with the link.

**Who writes and who clears it.** All of it goes through `linked-voice.ts`:

| Function | Does | Called by |
|---|---|---|
| `lentOf(row)` | which values are lent | every reader |
| `withoutLent(row)` | the row with only its own values | resolver, relink, save |
| `takeFromLink(row, voice, from)` | fills every gap from `voice`, writes the mark | relink, cast save, analysis link, mover |
| `carryLent(before, next)` | a value that was lent on `before` and is another on `next` stays lent | every server write that moves a row along: the followers in "Don't reuse" (`separateVoiceLocked`, `carryStranded`), a new uuid for the series or the book (`mintSeriesVoiceUuid`, `mintBookVoiceUuid`, `stampOwnRow`, `withRekeyedVariants`), a shared first design (`shareFirstDesign`, `persistSlot`), `movedMember`; all in `qwen-voice.ts` |
| `ownValue(row, engine)` | the user chose this value: takes it, with the uuid and the engine, out of the mark, and leaves the mark in place | every route that sets a voice for the row itself |
| `ownsQwenVoice(row)` | **the one test for "this voice is hers"** on a linked row: it has a mark, a Qwen slot, and the slot is not lent | `hasOwnMark` (`voice-uuid-fork.ts:405`), series writes |
| `oldLent(row, source)` | see "old casts" below | relink, mover, cast save |

**`ownVoiceId` is not used on a linked row any more.** It works only when the voice id differs from the row's own id, and Wren is usually `wren` in every book. Relink, the mover and `takeFromLink` delete it from a linked row, together with an outdated `sharedVoiceId`. `hasOwnMark` becomes: the old test, or `ownsQwenVoice(row)`. On rows without a link both fields keep their present meaning.

**Series writes pass over her.** A series pick, a series Auto and the save after a design skip a linked row that has a value of her own by the mark, and the rows that follow her, whatever their `voiceId` is. "All books" and the series rebaseline ask the user first and write her, as today.

`voiceState: 'locked'` is the user's word that she wants this voice. A cast save that stores a locked row takes all values out of its mark. `tuned` says nothing: every Save in the drawer sets it.

**A design on a lent voice in a confirmed book** writes the shared file, so the character she follows changes as well. The value stays lent. After a later relink to Bob she takes Bob's voice, and the design lives on with the character she shared it with. **In an unconfirmed book** nothing is shared, so a design there is for her alone and becomes her own (`ownValue`).

**Old casts.** A row without the mark reads exactly as today, so upgrading changes nobody's voice. One case is certain, and only that one is treated as lent: the row is linked, is not locked, has no `ownVoiceId` or `sharedVoiceId`, has no My voices slot, and renders **the same designed file** as the linked character **at this moment** (`qwenStorageKey` of both rows, both with a Qwen slot). Dropping it loses nothing, because the linked character still has it.

When the file proves the copy, every other value that equals the linked character's present one is lent too: each engine's slot, the engine and the persona. One save copied them together. Without this, an old Wren linked to Bob would get Bob's file and still speak with Wren's Kokoro voice. When no designed file proves it, equal presets or My voices ids prove nothing, and all her values stay hers. See owner question 1.

**A voice without a uuid** renders `qwen-<voiceId ?? id>`, so a new `voiceId` would change its file. A row that keeps such a voice gets a copy with a uuid first (`mintVoiceCopy`).

**Where the field has to be known:**

| Place | Rule |
|---|---|
| Cast PUT | The client's copy is ignored and the mark is taken from disk, as for `sharedVoiceId` (`preserveSharedVoiceIdOnCastWrite`, `preserve-cast-voices.ts`). The save then works out the new mark (section 3) |
| Stale second tab | A cast save names the revision it was made from, so it is refused with `stale_revision` once the row changed. A client that sends no revision sends values that do not match the mark: they become her own. She keeps a voice, and the mark cannot be forged |
| Re-analysis | Add to `PRESERVED_VOICE_FIELDS` (`merge-analysis-cast.ts:17`). `plan-overlay.ts` keeps every field the analysis does not own, so it needs only a test. `clearStaleLink` (`series-reuse-link.ts:237`) removes a stale link's voice from a `reused` row: it must take only lent values, or a designed voice is lost |
| Analyzer schema | Add to `characterSchema`, and to the `.omit(...)` in `handoff/schemas.ts:341`, so a model is never asked for it. `.omit` reaches top-level fields only: leave `matchedFrom.byHand` out of the grammar by hand |
| OpenAPI | On `Character`, marked read-only and server-owned; then `npm run openapi:types` |
| Browser | Keeps it when a route's answer is merged into a row (`cast-slice.ts:11-69`, and the server's twin list at `preserve-cast-voices.ts:173`). It never reads it: `borrowedVoice` stays the field the page works with |
| Merged or renamed id | Both `from` and `matchedFrom` keep the old id, so they still match. Finding the character goes through `buildCastResolver` with the id history. The resolver matches the id only literally today, so this is new work in task 3 |
| Restored or copied book | The mark travels inside `cast.json`. If the linked book is not there, the stored copy is what she plays. A second copy of a book gets new uuids (plan 316, section 4), so those values stop matching and are hers |
| A book whose id was re-made | `matchedFrom` points at an id that is gone. As above: the stored copy plays |

**Not chosen:** keeping the copy in a field of its own, apart from the row's voice. It would need no comparison, but every reader of raw rows (the holder scans, the orphan sweep, the series group, the assign question) would miss the voice she plays.

### 2. Reading: the link is the truth, the copy is a fallback

In a **confirmed** book a lent value is looked up through the link each time. The copy on disk is used when the lookup finds nothing.

| The linked character | The row plays |
|---|---|
| has a voice of her own | that voice, whole |
| has only lent values | the search goes on along her own link |
| is in an unconfirmed book | the row's stored copy: her changes there count once her book is confirmed |
| cannot be found, or her book cannot be read | the row's stored copy |
| has no voice at all | the row's stored copy. A read never takes a voice away; clearing is a write (section 4) |
| has a cloned voice | the row's stored copy. A clone is never lent, as today |

In a row's own **unconfirmed** book the stored value plays until the cast is confirmed.

This makes a stopped move harmless: a follower that was not written still plays the right voice.

`castAsRendered` measures `borrowedVoice` against `withoutLent(row)`. So the page sees the same thing before and after a reload, and the drawer's "borrowed" rules work for a saved row as well.

The loader in `hydrate-reused-voice-workspace.ts` has to return `castConfirmed` with the rows, and callers have to say which book the rows belong to. The callers: `book-state.ts` (two), `generation.ts`, `chapter-splice.ts`, `chapter-qa-repair.ts`, `qwen-voice.ts` (variant removal), `voices.ts`, `series-cast.ts`, `resolve-voice-for-copy.ts`, and everything that uses `castVoicesAfterWrite`.

### 3. Relink, and the automatic match

One pure function, `relinkVoice(storedRow, target, targetVoice)`, used by the route and by the cast save. It gets the row **as stored**: on the row the page sends, the link is already the new one and nothing would look lent.

1. Take the lent values away (`withoutLent`, with `oldLent` for a row without a mark).
2. Keep every own value.
3. Fill each gap from the target's voice: every engine slot, uuid, engine, persona. An engine the target has no voice for stays empty.
4. Write the new mark. `voiceId` becomes the target's link id. `ownVoiceId` goes.

When the target has a cloned voice, the answer is "she keeps her voice": the mover then treats X herself as a keeper and gives her a copy (section 4).

A uuid belongs to its Qwen slot: they are taken and dropped together. A My voices slot takes no uuid.

`link-prior` saves the link itself: `matchedFrom`, `voiceState`, the mark and the voice, in the same write. Today the page sends the link in a second request; that request then changes nothing. The page copies the voice from the answer's `castVoices`.

**The same character again** follows the same rule: lent values become the character's present ones, her own voice stays. The way back from a voice of her own is Auto (section 5, table row 18), which works after this plan and does not today.

**A character in a book she declined** ("Don't reuse") undoes the decline, as today: a row that is neither locked nor tuned takes the target's voice, with the same-book rows that moved with her.

**A locked row**: the link is not saved and the voice stays, as today. **A `tuned` row is linked like any other.** Today it is refused (#3842), because a link would have put the other voice on her. With the mark it cannot: her own voice stays and a lent one is replaced.

**The automatic match at confirm** follows the same function. The page sends a cast save with changed links; the save compares the stored link with the new one:

| Link in the save | What the save does |
|---|---|
| changed to another character | `relinkVoice` |
| unchanged, row has a mark | book confirmed: refresh the lent values. Not confirmed: leave them |
| unchanged, row has no mark | first `oldLent`: if it holds, write the mark from it. Otherwise fill as today, and mark what was filled. If nothing was lent and nothing filled, write **no** mark: an empty one would say "hers" for good |
| removed | the voice stays and is hers now, as today |

The automatic match must not undo a hand link. Today it does: it runs on each visit to the confirm step and gives every row that is not locked or tuned its best match. That now would change the voice as well. So `link-prior` writes `matchedFrom.byHand: true`, and `applyVoiceMatches` and the analysis link (`series-reuse-link.ts`) leave such a row alone. `cast-add-from-roster.ts:158` is a hand link as well and sets it too. Links made by hand before this change have no `byHand`, so an automatic match also leaves alone every row that has a full link (book and character id) and no mark.

### 4. One mover

`server/src/workspace/voice-follow.ts`:

```ts
/** Everything a voice change of one character writes, in every book, or nothing. */
export async function changeCharacterVoice<A>(p: {
  bookId: string;
  characterId: string;
  extraBookIds?: string[];                       // books the route itself needs, e.g. the link's target
  followers: 'move' | 'keep';                    // 'keep' = the user said "Only this book"
  gate: (bookIds: string[]) => Promise<boolean>; // the repaired-book refusal
  apply: (ctx: LockedBooks) => Promise<{ row: CastCharacter; more?: RowWrite[]; answer: A } | { refuse: A }>;
}): Promise<{ answer: A; moved: BookRef[]; kept: BookRef[] } | typeof BOOK_GONE>;
```

**Who is a follower.** A row in another book that links to X, or to another follower, and that is one of:

- marked: at least one lent value, or nothing of her own;
- without a mark: no voice at all, or `oldLent` is true for her;
- any other row in that chain that renders K: locked, K picked for her, or a `sharedVoiceId` from an earlier rebaseline. She is always a keeper.

Not a follower: a row that declined the book it links to, a row with a voice of her own on another file, and the target X is being linked to (see the loop below).

**What happens to a follower.** V is X's voice after the change.

| Follower | Result |
|---|---|
| confirmed book | takes V (`takeFromLink`). If X has no voice now, her lent values go too. Her own values stay |
| confirmed book, `followers: 'keep'` | keeper |
| confirmed book, V is a clone | keeper: a clone cannot be lent |
| any other row in the chain on K | keeper |
| her book, **or X's book**, is unconfirmed | secured: her lent values move onto a copy of K and stay lent, so she sounds as before. She takes V once both books are confirmed |

**A keeper** gets a copy of K of her own (`mintVoiceCopy(key, withVariants, true)`), and her mark is emptied, so it is hers. Her link stays. The rows that follow *her* follow her onto the copy. Two keepers that do not follow each other get a copy each, so neither can overwrite the other. No copy is made when K is a preset or a My voice (no design writes over those) or when K has no file; then only the mark changes.

A row on K that does not link to X is not touched.

**X's `voiceId` and the followers.** A follower whose `voiceId` was X's old link id gets X's new one. When X has a voice of her own, that is `X.id`, not the id of the character she is linked to.

**The last copy.** Moving the followers can leave a designed voice that no character uses: Wren in One has the only voice T, Two and Three follow her, and the user presses Auto. The base file is never deleted, but nothing in the app leads to it, and its moods are removed at the next start (`sweepOrphanVariantFiles`, `qwen-voice.ts:2444`). So when the change would take the last row off a designed file **and** followers would leave it, the mover writes nothing and refuses with 409 `last_voice`. The page asks once and sends `confirmLastVoice: true`. This holds for Auto, copy, pick and assign. See owner question 3.

**`secureFollowers(bookId, characterIds)`** is the mover's first half on its own: every follower gets the copy of the "secured" row above, every keeper hers, and X is not touched. It is for writers that cannot be one transaction, because they hold locks of their own or write book by book. They call it before they take a lock. If their own write then fails, only a split with the same sound is left. It is used by a cast save that changes a link (looked up without a lock), by `cast-merge.ts`, and by the series writes in section 5.

**Order of work:**

1. Without locks: read the library, find the followers, ask `gate`. Add the book X is linked to **now**: `oldLent` compares with it, so it must not change meanwhile.
2. `withBookOps` on all books, then `withCastLocks` on all of them. Never one inside another.
3. Read again. If the followers are not the planned ones, start over once with the new set, then refuse with "try again".
4. `apply` checks the request and returns X's new row. Nothing is on disk yet.
5. Make the copies.
6. Write each book once with `writeAllOrNone` (`assign-series-all.ts`, moved to the workspace folder). Keepers first, then followers, **X's book last**. Until that last write every follower still reads X's old voice through her link, and right after it X's new one. `writeAllOrNone` needs two changes: it returns the books it could not put back, and the caller gives the sentence.
7. On a failed write: put the earlier books back byte for byte, then remove the copies. If a book cannot be put back, keep its copy and name the book in the answer.
8. Tell waiting previews and running designs (`followMovedHolder`, `qwen-voice.ts:830`).

If the process stops between two writes, keepers already have a safe copy with the same sound, followers read through their link, and X is unchanged. Nothing has to be found and finished later.

**Books that cannot be read.** A book of the series that cannot be read may hold a follower that needs a copy. When X leaves a voice that has a file, the change is refused, nothing is written, and the sentence names the book. This is the rule a design has today (`refuseIfSeriesUnreadable`, `qwen-voice.ts:856`). A pick on a row whose voice has no file goes through. A library folder that cannot be listed answers the existing `scan_blind`.

**Books that are busy.** A render in a follower's book is no reason to refuse: it read its cast at the start, K stays on disk, and the page marks the chapters as out of date the next time it loads. An analysis in a follower's book is none either: it reads `cast.json` again under the lock when it saves (read, plan 291). An analysis in X's own book refuses (`castIdentityBusyRefusal`). `copy-voice` and `assign` do that today; for `link-prior`, `override` and unassign it is new.

**A loop.** X is linked to Y, who follows X. Y and the rows between them are taken out of the followers. They keep the voice they have as their own, on the same file, and X takes it from Y. Without this the two would point at each other and neither would have a voice.

**When a cast is confirmed** (`castConfirmed` goes from false to true in `PUT /state`), the save of `state.json` is followed by a refresh of the lent values under the cast lock, inside the same book-op. If it fails it is logged: from now on the link is read anyway. Followers of this book's characters in other books read the link as well from this moment, and are written at their next save.

**Locks.** No new lock class. `design` and `library-voice` are taken before the mover is called; the mover takes `book-op`, then `cast`. The confirm step releases `book` and `state-json` before it takes `cast`. A route must not hold a `book-op` when it calls the mover.

### 5. Who uses the mover

| Action | `followers` | X |
|---|---|---|
| Hand link (`link-prior`) | move | `relinkVoice` |
| Assign a designed voice (`copy-voice`) | move | as today: a copy, all values her own |
| Pick a voice for one row (`override`, `scope: 'book'`) | move | `ownValue`. `scope: 'book'` alone is not "Only this book": the page sends it by itself (`profile-drawer.tsx:1750`, `assign-preset-flow.ts`) |
| Auto (`override: null`, `scope: 'book'`) | move | all slots and the engine go. The uuid goes too when the row is linked, or when a row that does **not** move with X is on that file (`voiceFileIsAnothers`, #6585). Otherwise it stays, as today. A linked row then plays the linked voice again |
| Assign from My voices, no series question | move | all own |
| "Only this book" | keep | as today |
| "All books in the series" | move | see below |
| Unassign a My voice | move | as Auto, for the slots of that voice |
| Design that takes a group off a shared file (#6429) | move | the group's copy; X is the group's root |
| "Don't reuse" | as today | as today; her followers through `carryLent` |
| Cast save that changes a link (automatic match) | `secureFollowers` before the save | `relinkVoice` |

**Writes for a whole series** ("All books", a series rebaseline, a series pick or Auto) keep their own walk, book by book, in three steps:

1. `secureFollowers` for the rows about to be written, leaving out followers that are written themselves.
2. The walk, as today. The picked row's values are her own. Another written row that links to a written row has them as lent. Any other written row has them as her own.
3. The secured followers take the new voice. If this fails it is logged: they read it through their link.

**An explicit pick.** `PUT /override` gets `explicit?: boolean`. The page sends `true` when the user chose a voice in the picker or by Assign, and leaves it out for the save that follows a design or a Save of the drawer. With it:

- a same-id row on a preset, with no uuid, takes the voice and its uuid together (today it is skipped, `voices.ts:1520`);
- a value equal to the lent one becomes her own.

Without it, a same-id preset row is left alone, and writing the lent value back leaves it lent.

**#6591 belongs here** and is small. On a cast save, a Qwen slot with only a name, where that name is the one the link lends, is the lent slot: the whole slot is put back, `libraryUuid` and `provenance` included, and it stays lent.

**The answer and the page.** `link-prior`, `copy-voice`, `override` (scope book) and `assign` add `followers: { moved: [{ bookId, title }], kept: [{ bookId, title }] }` when there are any. The page shows one line: "Wren's voice also changed in Book Three." or "Wren keeps her voice in Book Three." The "Only this book" text in the assign dialog says the second as well. The existing `books[].outcome: 'follows'` becomes `'kept'`.

### 6. What goes away

| Today | Replaced by |
|---|---|
| `myVoiceLinkOf`, `isLentMyVoiceSlot` (`qwen-voice.ts:205-221`) with their two known gaps | `lentOf(row)`. Gap 1 (the source changed voice later): the follower moved with her, or reads her voice. Gap 2 (she was given the same My voice herself): the assign takes it out of the mark |
| The `copied` and `sameLink` slots in `dropBorrowedVoices` (`cast-as-rendered.ts`) that guess which stored slots an earlier save copied | the mark |
| The five arms in `cast-link-prior.ts` that decide what is copied (`shouldDenormaliseVoice`, `takesTargetUuid`, `copiedOtherSlots`, `linkedToTarget`, `rejoins`), and `keepSourceVoice` for `tuned` | `relinkVoice` |
| `copiedFor`, `groupRoot`, `stillSameVoice`, `movedTo` (`variant-base-rev.ts`, `voice-uuid-fork.ts`): finding a group move that stopped half way | the mover writes all or nothing. No released version wrote these records (#6461 is in no tag) |
| `dropLentVoice` in `cast-slice.ts` | the route's answer |

**What stays**, because it answers another question: `ownVoiceId` and `sharedVoiceId` on rows without a link (is this row on the shared *id*?), the "Don't reuse" marks and records, `copiedFrom` / `copiedAt` (drift, stale variants), and `planVoiceGroups` itself for a design in place. In `dropBorrowedVoices`, the arm "a stored slot the page neither sent nor borrowed" stays: it is about a page that was not told, not about a link.

The old-cast check in section 1 is the one comparison this plan adds. It compares two rows as they are now, not a record left behind, and only for rows without a mark.

## State table

K, A, B and T are designed files; L is a My voice; P is a preset. "Plays" is checked by the bytes of the file the render would read (`qwenStorageKey` on the hydrated row), never by the name in the slot. Each row: do the action, check; design Z in place, check again; save every book again, check again.

### X, the changed row

| # | X before | Action | X plays | X after |
|---|---|---|---|---|
| 1 | lent A (all engines) | link to Bob (B, Kokoro P) | B; Kokoro slot P | lent from Bob |
| 2 | lent A with Kokoro | link to Bob, who has only Qwen | B; no Kokoro slot | lent from Bob |
| 3 | lent A | link to Bob, who has no voice | none (Auto) | mark with no values |
| 4 | lent A | link to Bob, who has only preset P | P | lent from Bob |
| 5 | lent A | link to Bob, who has a clone | A, from a copy of her own | link saved, own |
| 6 | own designed T (also `tuned`) | link to Bob; then a series Kokoro pick for Bob | T both times, on Qwen | own, no `ownVoiceId` |
| 6b | row 6, and she and Bob have the same id | as row 6 | T | own |
| 6c | own voice without a uuid (`qwen-<voiceId>`) | link to Bob | the same bytes, from a copy | own |
| 7 | own Kokoro P, lent Qwen A, engine Kokoro | link to Bob | P; Qwen slot B | Kokoro and engine own, rest lent |
| 8 | lent A, `tuned` | link to Bob | B | lent |
| 9 | lent A, then locked | link to Bob | A | own; link unchanged |
| 10 | no mark, same file as the linked Wren, with her Kokoro slot, engine Kokoro and persona | link to Bob (B, Qwen only) | B on Qwen; no Kokoro slot; Bob's persona | lent |
| 10b | row 10 without a uuid on either row | link to Bob | B | lent |
| 11 | no mark, other file | link to Bob | hers | own |
| 12 | no mark, same My voice or preset as Wren | link to Bob | hers | own |
| 13 | lent A; Wren has moved to T | link to the same Wren | T | lent |
| 14 | own T | link to the same Wren (A) | T | own |
| 15 | lent A | automatic match to Bob | B | lent |
| 16 | linked by hand to Bob | automatic match to Wren | B | link unchanged |
| 17 | lent A | Auto | A | lent, uuid from the link |
| 18 | own T, linked to Wren (A), no followers | Auto | A | lent. T's file stays on disk |
| 18b | own T, not linked, the only one on T; Y follows | Auto | refused `last_voice`; with the confirmation none, Y none too | |
| 19 | own K, shared with Z, not linked | Auto | none | no uuid. Z's design does not reach X |
| 20 | lent L | pick Kokoro, then `qwen-L` again by Save | L, with `libraryUuid` | lent (#6591) |
| 21 | lent L | assign L to her | L | own: a variant is refused |
| 22 | lent L | design a variant | accepted (200), not refused; same result as on main for a slot a link lent | |
| 22b | row 3, then Bob gets his first design B | none on X | B | lent |
| 22c | lent A, unconfirmed book | design T for her, then confirm | T | own |
| 22d | own T, `reused`, linked to a later book | analysis again (`clearStaleLink`) | T | own, link gone |

### Y, the follower

Y is on K with X. Z is on K without a link. For each action of X (relink, copy, Auto, assign, preset pick, "Only this book", assign a clone):

| # | Y | relink / copy / assign | Auto | preset pick | "Only this book" | clone |
|---|---|---|---|---|---|---|
| 23 | lent, confirmed | X's new voice | X's new voice, or none | the preset (owner question 2) | copy of K | copy of K |
| 24 | only linked, nothing stored | as 23 | as 23 | as 23 | copy of K, stored | copy of K, stored |
| 25 | no mark, on K | as 23 | as 23 | as 23 | as 23 | as 23 |
| 26 | lent, `tuned` | as 23 | as 23 | as 23 | as 23 | as 23 |
| 27 | locked, on K | copy of K | copy of K | copy of K | copy of K | copy of K |
| 27b | no mark, on K, with a `sharedVoiceId` | copy of K | copy of K | copy of K | copy of K | copy of K |
| 28 | own T | T | T | T | T | T |
| 29 | declined X's book | unchanged | unchanged | unchanged | unchanged | unchanged |
| 30 | her book unconfirmed, or X's | copy of K; once both are confirmed X's voice | same; none if X has none | same | copy of K, before and after | same |
| 31 | Y2 follows Y | as Y | as Y | as Y | with Y, on Y's copy | with Y |
| 32 | X's voice does not change (row 6, 9) | K | – | – | – | – |

Every row must also survive a design of Z.

### History

Run rows 1, 6, 10, 23, 27 and 30 again after each of: a series rebaseline to K; "Don't reuse" and then linking again; a pick of the same K with `explicit`; the cast saved once by a page loaded before the change; X's file designed again in place; X merged into another character of her book; the link's book deleted; X relinked to Y (the loop).

### Failures

| Failure | Expected |
|---|---|
| write of the 1st, 2nd or last book fails | every `cast.json` byte for byte as before; no new voice file left |
| putting a book back fails as well | the copy stays, the answer names the book, she plays the same bytes |
| the process stops after the 1st or 2nd write (throw with rollback switched off) | X old: followers play X's old voice; keepers play K's bytes |
| a series book cannot be read | refused with its title; nothing written |
| a follower appears between plan and locks | second plan includes her |
| a lock times out | 500 with the curated sentence, no path; nothing written |

Also: "Don't reuse" on X, then X copies a voice: Y goes along both times (`carryLent`). And "Only this book" on Y (row id `wren` in every book), then a series Kokoro pick and a series Auto for Wren in One: Y plays the same bytes throughout.

## Tasks

Test first, one commit each, all in one PR. Start after #6585 is on main (`voiceFileIsAnothers`). Tasks 1 to 4 can be reviewed on their own; between task 6 and task 10 some routes move followers and some do not, so do not merge half.

Server tests go next to the file. For everything through routes, use the helpers of `own-voice-write-paths.test.ts` (`writeBook`, `writePt`, `readPt`, `designed`, `row`, `post`); move them to `server/src/test-utils/voice-world.ts` in task 1.

| # | Task | Files | Done when |
|---|---|---|---|
| 1 | **The mark, as pure functions**: all of the table in section 1, and `relinkVoice`. No caller yet | new `workspace/linked-voice.ts` + test; `test-utils/voice-world.ts` | Rows 1 to 4, 6, 7, 8, 10 to 14 pass on plain rows. Input rows are never changed |
| 2 | **The field survives.** Schema, analyzer grammar, preserved fields, cast PUT takes it from disk, OpenAPI, generated types, browser keep lists; `matchedFrom.byHand` the same way. The guard test for writes outside the list, with a count per file as in `cast-lock.guard.test.ts` | `handoff/schemas.ts`, `merge-analysis-cast.ts`, `preserve-cast-voices.ts`, `openapi.yaml`, `src/lib/api-types.ts`, `cast-slice.ts` | A row with a mark comes unchanged through a PUT with a forged or missing mark, a re-analysis and a re-parse. The analyzer grammar contains neither field |
| 3 | **Reading.** Section 2, with the id history. Rows without a mark read as today | `hydrate-reused-voice.ts`, `hydrate-reused-voice-workspace.ts`, `resolve-voice-for-copy.ts`, `cast-as-rendered.ts`, the callers listed in section 2 | Each row of the table in section 2, from rows written with a mark. Every existing hydrate test passes unchanged |
| 4 | **The cast save and the analysis link.** The table in section 3; a locked row clears its mark; #6591; `clearStaleLink` takes only lent values. Remove the `copied` arm | `book-state.ts`, `cast-as-rendered.ts`, `series-reuse-link.ts` | Rows 15, 20, 22d; `borrowedVoice` is the same before and after a save and reload; a second save with nothing changed writes the same bytes |
| 5 | **Move helpers out of the route**, no change in behaviour: `mintVoiceCopy` with its save tracking and error class, the design watchers with `followMovedHolder`, `refuseIfSeriesUnreadable` | new `workspace/voice-copy.ts`; `qwen-voice.ts` keeps re-exports; `writeAllOrNone` to `workspace/write-all-or-none.ts` with the two changes of section 4 | All existing tests pass; `npm run check:cycles` passes. Without this the mover would import a route that imports the mover |
| 6 | **The mover and `secureFollowers`**, with no route using them. First write the failing cases of "What happens today" as tests through the routes, marked `it.fails`; tasks 7 to 10 turn them round | new `workspace/voice-follow.ts` | Rows 5 and 23 to 32 with a plain `apply`, `last_voice`, and the whole failure table. The lock guard tests pass without a new exception |
| 7 | **Relink.** The route saves link, `byHand` and mark, goes through the mover, refuses during an analysis, answers `castVoices` and `followers`, and has a handler with `requestFailureMessageFs`. The cast save and `cast-merge.ts` call `secureFollowers` | `cast-link-prior.ts`, `cast-add-from-roster.ts`, `book-state.ts`, `cast-merge.ts`, `cast-slice.ts` (`applyManualMatch`, drop `dropLentVoice`), `layout.tsx`, `src/lib/api.ts` (mock, line 5956 too) | Rows 1 to 14 through the route, and the loop. The tests at `cast-decline-voice-link.test.ts:921-990` and the `tuned` ones in `cast-link-prior.test.ts:387-493` say the new rule. The link is saved even if the page never sends its second request |
| 8 | **The automatic match leaves hand links and old links alone** | `cast-slice.ts` (`applyVoiceMatches`), `series-reuse-link.ts` | Rows 15 and 16; link by hand, reload the confirm step, link and voice are the same; the same for a full link without a mark |
| 9 | **Copy, pick and Auto.** `explicit`, the uuid rule for Auto, the `last_voice` question, and series writes that pass over her | `cast-copy-voice.ts`, `voices.ts`, `openapi.yaml`, `assign-voice-shared.ts`, `profile-drawer.tsx`, `assign-preset-flow.ts` | Rows 6 (series pick), 17 to 19 and 23 to 31 for these actions. An explicit series pick reaches the preset row; the save after a design does not |
| 10 | **My voices and series writes.** "Only this book" keeps; the three steps of section 5 for "All books", rebaseline and series pick; unassign. New dialog line and outcome | `voice-library.ts`, `voice-override-linked.ts`, `voices.ts` (series scope), `assign-library-voice.tsx`, `openapi.yaml` | Rows 21 and 23 to 31 for these actions, also "All books" with Y's book unconfirmed. Plan 312's decision 5 is corrected |
| 11 | **Confirm refreshes the book** | `book-state.ts` | Row 30, also when the refresh fails |
| 12 | **Design and "Don't reuse".** Before a design, a lent value is brought up to date under the cast lock, so an old key is never written. `carryLent` in the writers of section 1. `hasOwnMyVoiceQwenSlot` reads the mark; remove the lent-slot check | `qwen-voice.ts`, `cast-design.ts`, `single-design.ts`, `voice-uuid-fork.ts` (`hasOwnMark`) | Rows 22 to 22c; a design by a follower that a stopped move left behind writes X's file, not K; "Don't reuse" keeps the followers' marks |
| 13 | **Group moves use the mover.** Remove `copiedFor`, `groupRoot`, `movedTo`, `stillSameVoice` | `qwen-voice.ts` (`moveVoiceGroup`), `voice-uuid-fork.ts`, `variant-base-rev.ts` | All #6429 tests pass, except those that build a half-finished move: each is replaced by a stop between two writes. `git grep copiedFor` finds nothing |
| 14 | **The page says it**, and one browser test | the cast flow files, `e2e/` | Link by hand, reload: the drawer shows the new voice as the linked one. One case at phone width |
| 15 | **Records.** Plans 310 and 312, release notes (both files), `INDEX.md`, the count of `requestFailureMessage` calls and the mover in `CLAUDE.md`, the on-box row on all three surfaces | docs | `npm run check:onbox-register`, `check:plan-numbers`, `check:utf8` |

Task 13 is last of the server work on purpose. It removes working code, and the tests of tasks 6 to 12 protect it. If it turns out larger than one commit, ship without it and file it with this section as its brief.

## Invariants to preserve

- A value is taken from a row only when the mark (or, without a mark, the equal uuid) says it was lent.
- A relink, copy, pick, clear or assign writes over no voice file and deletes none. The last row leaves a designed file with followers only after the user said so.
- A read never leaves a row without a voice that has a stored one.
- A clone is never lent and never copied.
- Every multi-book write is done under `withBookOps` and then `withCastLocks`, with the decision made on rows read inside them (`cast-lock.ts`, rules 1 to 4).
- X's book is written last.
- A row without a mark reads as it did before this change.

## Test plan

### Automated coverage

- Vitest, server: the state table as data (`voice-follow.matrix.test.ts`), checked by file bytes. Generate it, as `own-voice-write-paths.expected.ts` does, but write the expected letters by hand from this plan: a recorded result would only repeat the code.
- Vitest, server: the failure table, using the fault hooks already in `own-voice-write-paths.test.ts`.
- Vitest, frontend: `applyManualMatch`, `applyVoiceMatches`, the keep lists, `explicit` in each caller of `setVoiceOverride`.
- Playwright: task 14.

**Checks by breaking the code.** Each change below must turn at least one test red. Undo each one before the next.

| Break | Must fail |
|---|---|
| `lentOf` ignores `from` | a row whose stored link was changed by another writer while the mark stayed: her values are hers |
| `lentOf` ignores the value | row 28 with a leftover mark that names K |
| `ownValue` removes the whole mark instead of one value | a pick of the same K with `explicit`, then X copies a voice: Y keeps K's bytes. (Without a mark, `oldLent` would take her along) |
| `carryLent` left out of "Don't reuse" | "Don't reuse" on X, then X copies a voice |
| `oldLent` always false / always true | row 10 / rows 11, 12 |
| `oldLent` takes only the uuid | row 10 (Kokoro slot and engine) |
| series writes do not ask the mark | row 6b with a **Kokoro** series pick. A designed voice name proves nothing: the uuid check skips it anyway |
| the uuid is not dropped with its slot | rows 3, 4, 17, 19 |
| `clearStaleLink` removes own values too | row 22d |
| `last_voice` never asked | row 18b |
| X's book written first | the stop test for a row without a mark |
| keepers without a copy | "Only this book", then a design of Z |
| one copy for two keepers | two keepers, design one, check the other |
| rollback removes copies before the books are back | the failed-rollback row |
| followers from the first read only | a follower that appears before the locks |
| unconfirmed book treated as confirmed, in the mover and in the reader (two checks) | row 30 |
| a source without a voice empties the row on read | the merge and the deleted-book history |

### Manual acceptance walkthrough

On the box, with a real voice engine (one row in the register, hardware: a GPU with Qwen):

1. Series with three confirmed books. Wren in Two is linked to One, Wren in Three to Two. Make a chapter in Three.
2. Link Wren in Two to another character. The page says that Three changed too. Make the chapter in Three again: it has the new voice, on Qwen, not on Kokoro.
3. Assign a My voice to Wren in Two with "Only this book". Design the first character's voice again. Wren in Three sounds as in step 2.

## Out of scope

- A tool that finds and repairs rows that were split before this change. They keep their voice; Auto on a linked row brings the linked one back.
- Two rows on one file by the user's choice, with no link between them (#6585 and plan 310 cover the designs).
- Series writes in unconfirmed books, apart from protecting the followers. They are left alone, as today.
- Voice files in a backup (#485, plan 316).
- Following across languages: the rules for a language mismatch stay as they are.

## Owner questions

1. **Old books: may the app treat an identical voice file as "came from the link"?** Example: in your existing Book Three, Wren plays the very same designed file as Wren in Book One, and the book was saved before this change. You link her to Bob. *Recommended: yes.* She takes Bob's voice whole, and Wren in Book One still has the old one. The Kokoro voice, engine and voice description go with it when they equal Book One's. With "no" she keeps Wren's voice, so in books you already have this bug stays. A designed voice that differs always stays hers. So does a preset or a My voice when there is no identical designed file.
2. **Do the followers also move when you pick a preset, or assign or remove a My voice?** You named relink, copy and clear. Example: you give Wren in Book Two the Kokoro voice "Bella". *Recommended: yes*, Wren in Book Three gets Bella too, unless you chose a voice for her there or said "Only this book". Today she stays on the old voice.
3. **When a change would leave a designed voice that no character uses.** Example: Wren in Book One has a voice you designed, and Books Two and Three follow her. You press Auto in Book One. All three lose the voice, and its moods are deleted at the next start. *Recommended: ask first*: "No other character uses this voice. Change it in 3 books anyway?" The other choice is to let Books Two and Three keep it, which goes against "a follower moves along on clear".

## Calls made in this plan

- A design on a lent voice does not make it hers (section 1).
- `tuned` is not proof of a choice; `locked` is.
- "Only this book" in Book Two also separates Book Three from Book One's later designs. That follows from "a copy nobody else can overwrite".
- Linking to the same character again does not take away a voice of her own. Auto does, and brings the linked voice back.
- A saved (`tuned`) character can be linked by hand; today the link is silently not saved.
- A change in an unconfirmed book reaches followers in other books when that book is confirmed.
- A book of the series that cannot be read refuses the change.
- A clone given to X leaves her followers on a copy of the old voice.
- In a book saved before this change, a linked My voice counts as her own until Auto is pressed on her. Until then an emotion variant is refused for her.
- A merge in X's book counts as the followers' new link target: they play the merged character's voice, or their stored copy if she has none.
- The automatic match no longer replaces a hand link.

## Ship notes

Not shipped yet.
