---
status: draft
revision: 9 (revisions-only scope, chosen by the operator 2026-10-02 after four assumption-checker passes; passes 5-7 folded; pass 8 CLEAN, its minors folded)
issues: "#3400, #3397"
supersedes-client-guards-from: "#3376 / PR #3395 (merged 9f379fb6)"
---

# revisions.json becomes server-owned: per-operation writes

## Problem

`<bookDir>/.audiobook/revisions.json` holds:
- the pending A/B takes;
- dismissed drift;
- accepted segment selections;
- the Revision History timeline.

**The client writes it as a whole-file replace.** The persistence middleware PUTs the entire slice through nine `revisions/*` rules built by `revisionsPatch` (`src/store/persistence-middleware.ts:231-251`). The server writes that over the file with no lock and no validation (`server/src/routes/book-state.ts:789-790`). Any stale client state erases disk. PR #3395 (#3376) added client guards over six review passes, and each closed one ordering and opened another (#3400).

**Pending entries are client-created and only for the active book** (#3397):
- **Stuck:** a Fix-audio entry enqueued `playable:false` never flips if the user leaves the book first.
- **Lost:** a splice that runs while its book is not active never gets an entry.

### Also fixed here

| | Defect | Evidence |
|---|---|---|
| D1 | Accept and reject are not atomic. The slice action persists *before* the audio call, so a 409 on restore leaves the timeline saying "rejected". | `layout.tsx` ~2485-2568 |
| D6 | The A/B player opens `pending[0]`, not the entry the user came for. A leftover entry can become the preview player, and approving it skips the preview fan-out. | `layout.tsx:2474-2479,2509` |
| D7 | `mockPollRevisions` returns the canned fixture for every book and ignores `MOCK_BOOK_STATES`. | `src/lib/api.ts:1931-1973` |
| D8 | `computeRevisionsForBook` returns `pending: []` whenever the cast is empty. | `server/src/routes/revisions.ts:132-135` |

### Not fixed here: the chapter-take lifecycle (one new design issue)

Four spec passes showed that making the **audio files** of an A/B pair safe means owning the whole lifecycle of a chapter's takes. That lifecycle has many unfenced writers and readers: finalize, restructure (split/merge/rename/refresh-titles), export, companion sync, and the boot fsck. That needs its own design. This deliverable leaves every audio-file behaviour **exactly as it is today** and files one design issue, **#3456 "Chapter take lifecycle: ownership of live and `.previous` audio"**. Its input is the four passes' findings, including:

- reject deletes the live take before restoring, and a failed restore followed by Approve leaves no audio (`chapter-audio.ts:420-438`);
- a failed segments rename is swallowed;
- reject restores only audio and segments; the `state.json` take fields, loudness, peaks and embeddings stay with the rejected take;
- lufs is written before preserve runs (`finalize-chapter-write.ts:210` vs `:359`);
- `state.json` has unlocked whole-file writers;
- no exclusion between accept/reject and jobs:
  - splice and QA repair read files before registering;
  - stalled or displaced generation bodies keep finalizing (`generation.ts` ~2077-2084);
- restructure leaves `.previous.*` under the old slug, and fsck later promotes it into a stray `<oldslug>.mp3`;
- split and merge keep the chapter id but delete the live take, so `.previous` survives;
- a failed finalize rename (`:365`) leaves the live take missing and P set to the take under review;
- `.previous` is always named `.mp3`, and the A-side routes are mp3-only;
- reparse races in-flight jobs (`abortInFlightSplice(bookId, null)` is a no-op);
- a fingerprint, marker or exclusion-counter approach was tried, and the passes record why each fell short.

The issue names its owed decision: **which component owns a chapter's live and `.previous` files, and how other writers are fenced.**

### Dispatched now as an independent fix

**Boot fsck destroys valid m4a/ogg A/B pairs.** It tests the literal `<slug>.mp3` (`fsck-orphan-audio.ts:80-91`), so on every boot it promotes `.previous.mp3` over a live `.m4a`/`.ogg`. The fix: promote only when no live audio of any extension exists. It gets its own issue, branch and PR, with no design needed.

## Decisions

Recorded by the operator on #3400/#3397 and in session, 2026-10-01/02:

1. Server-side per-operation writes. The client never writes revisions.json.
2. Server-derived pending, for every source.
3. Accept and reject are each **one server request** that runs the audio step and the JSON write in that order. The JSON is written only if the audio step succeeded.
4. One route per operation.
5. #3395's client guard machinery is deleted from `main`.
6. **Revisions-only scope.** The audio step is today's code, moved but unchanged. The take lifecycle is filed separately (above).
7. Two PRs: PR 1 is the server, dark; PR 2 is the client cutover.

## Design

### 1. The store

**`server/src/workspace/revisions-store.ts`** owns every read and write of revisions.json. It is modelled on `script-review-ledger.ts`.

**Writes** run under `withKeyLock(\`revisions:${path.resolve(bookDir)}\`)` (`file-lock.ts:218`). The key is normalised once, inside the store, so callers that spell `bookDir` differently cannot split the lock. The read, and every decision derived from it, happens inside the lock. **No file other than revisions.json is touched while the lock is held.**

**It is a leaf lock.** Nothing acquires another lock class while holding it. Verified: generation, splice, QA repair, finalize and chapter-audio hold no cast, design or library-voice lock, and the reparse wipe's revisions branch sits beside its `withCastLock` branch rather than inside it (`book-state.ts:1132-1204`). Add the rule to the lock-order comment in `cast-lock.ts:11-24` and to CLAUDE.md's rule 4.

**Reads** (`readRevisions`) take no lock. `writeJsonAtomic` renames atomically, so a reader sees one whole version. The GET handlers therefore cannot hit a lock timeout, so a lock-timeout curation site is not needed on them. (They still call `requestFailureMessage` once each, for the corrupt/newer-schema 500s: `revisions.ts` has two sites and `qa-report.ts` one.)

**File shape, `schema: 1`:**
```ts
{ schema: 1,
  fileId: string | null, // `${epochMs zero-padded to 15 digits}-${random}`, minted on the store's first write and on every reset; a missing or legacy file reads as null
  rev: number,           // +1 on every write within one fileId; a missing file reads as 0
  pending: Revision[],   // ≤1 entry per chapterId
  dismissed: string[],
  acceptedSelections: Record<revisionId, Record<segmentIndex, 'A'|'B'>>,
  timeline: Record<chapterId, TimelineEntry[]> }
```

Server-recorded entries carry `origin: 'server'`. Legacy (client-written) entries don't.

**Normalisation on read** never writes. It:
- drops the legacy `drift` copy;
- defaults missing fields;
- drops legacy entries with `playable:false`;
- keeps legacy `playable:true` entries only if `.previous.mp3` exists;
- keeps the last entry when a chapter has several.

This `.previous.mp3` filter applies to the **read view only**. An accept/reject's step 3 looks up its own entry by id in the entries **as stored** (the same normalisation without that filter), because the op's own audio step has by then consumed `.previous`; otherwise a legacy entry, which is every pending entry in production today, would read as gone and its outcome would never be recorded.

**Reparse and replace** no longer delete the file. They **reset** it **through the store**, under its lock, to an empty state with a **new `fileId`** and `rev: 0`. Today they `rm` it outside any lock (`book-state.ts:1199-1203`). Once the store has written a file, its `fileId` never reads `null` again, so a `null` `fileId` only ever means "a legacy file nobody has written yet" (see the cache rule in §4).

### 2. HTTP contract

**Accept and reject return `200 RevisionsState`**:
`{ bookId, fileId, rev, pending, dismissed, acceptedSelections, timeline }`.

**Dismiss also returns `200 RevisionsState`**: a full state, so the cache's `rev` rule never has to apply to a partial response.

**The audio step is today's code.** The bodies of `DELETE …/audio/previous` (`chapter-audio.ts:374-395`) and `POST …/audio/previous/restore` (`:400-441`) move unchanged into two exported functions in `server/src/audio/previous-audio.ts`:
- `acceptPreviousAudio(audioRoot, slug)`: deletes `.previous.*`, swallowing unlink errors as today. Returns `'deleted' | 'none'`.
- `restorePreviousAudio(audioRoot, slug)`: keeps today's delete-then-rename order and its swallowed segments rename. Returns `'restored' | 'none'`, or throws (today's fixed 500).
- The private helper `findPreviousChapterAudio` (`chapter-audio.ts:233`) moves with them. The GET handlers (`:215`, `:329`) import it from the new module.

**What stays in the routes, in today's order:**
- the `isGenerationActive` 409, which today runs **before** the chapter-id parse and book lookup (`:403-415`);
- the chapter-id parse and the book/chapter lookups, with their 404s. Today's status for a bad chapter id is 404, not 400.

That keeps `audio/previous-audio.ts` free of any import of `routes/generation.ts`. The old routes call the functions in PR 1, so their status codes and order are today's. The existing tests (`chapter-audio.test.ts:560-589`) plus a new test for "invalid chapter during generation → 409" pin it.

#### `POST /api/books/{bookId}/revisions/{revisionId}/accept`

Body: `{ selection?: Record<segmentIndex,'A'|'B'> }`.

1. **Under the lock:** find the entry.
   - It's absent, but the timeline has an `accepted` entry whose **`id` equals this `revisionId`** → 200 with the current state. (Accept and reject timeline entries use `id = revisionId`, `revisions-slice.ts:170-178`. The schema's own `revisionId` field means "rollback target" and is not the one to match.)
   - Otherwise absent → 404 `revision_not_found`.
   - The entry's `chapterId` is no longer in `state.chapters` (a restructure whose best-effort drop failed) → drop the entry (one write) and return 404 `revision_not_found`. The prompt clears instead of looping.
2. **Outside the lock:**
   - **Refuse to delete the last copy.** If no live chapter audio exists (`findChapterAudio`) **and** `.previous` does exist, return 409 `live_audio_missing` and change nothing. A failed restore leaves exactly this state (`chapter-audio.ts:422-434`), and so does a failed finalize rename. Either way, accepting would delete the only copy. After a failed finalize rename, `.previous` holds the take under review, and after a server restart fsck may already have promoted `.previous`. In both cases the timeline can still record an outcome that doesn't match the audio. That is a residual for the take-lifecycle issue; no audio is lost. This is a read-only pre-check; the audio code is unchanged. **The recovery is to retry Reject**, which works while `.previous` is intact. If neither file exists, there is nothing to lose: accept proceeds and clears the entry, as main does today, where the old client treats the DELETE's 404 as success (`api.ts:10220`).
   - Otherwise run `acceptPreviousAudio`. Both `'deleted'` and `'none'` proceed; `'none'` is today's 404-as-success.
3. **Under the lock:** re-read. The entry is looked up **by id in the stored list, without the legacy `.previous.mp3` filter** (§1), since step 2 has just consumed `.previous`; a legacy entry therefore commits exactly like a server one.
   - **If the entry is no longer present** and the timeline already holds this op's outcome for this id (another tab finished the same op), return 200 with the current state.
   - **If the entry is gone for any other reason** (a newer upsert or a reparse reset — an opposing accept/reject on the same chapter can no longer get here, see "Per-chapter serialisation" below), write nothing and return 409 `revision_gone` with the current state. That way no outcome is appended twice and nothing is written to a reset file. For reject, the restored audio stands with no timeline record. That is logged, and it belongs to the take-lifecycle residuals.
   - Otherwise remove the entry, set `acceptedSelections`, and append `accepted` using the reversible-chain rule from `appendTimelineEntryHelper`. One write, `rev + 1`.

**Per-chapter serialisation (PR #3504 review, pass 1).** Step 2 runs outside the *revisions* lock, so on its own nothing ordered two ops on one chapter: a reject parked in `restorePreviousAudio`'s live-take unlink let an accept's `live_audio_missing` pre-check still see the live file, the accept deleted `.previous` and committed `accepted`, and the reject's rename then hit ENOENT — both takes gone, the timeline saying accepted, and a retried reject answering 404. Accept and reject therefore each run **steps 1–3 inside one in-process per-chapter key**, `withKeyLock(revision-op:<resolved bookDir>:<chapterId>)` (`revisionOpLockKey` in `revisions-store.ts`). The revisions lock stays a leaf, taken *inside* this key for steps 1 and 3 only. **Lock order: `revision-op` → `revisions`; never take `revision-op` while holding `revisions`.** The second op on a chapter therefore starts only after the first has committed, and answers the outcome already defined for an entry the other op resolved: begin finds it absent, so 404 `revision_not_found` (or 200 for the same op repeated). The chapter id is only known from the entry, so the route resolves it with a lock-free read first; with no pending entry begin answers already-done/not-found and does no audio, so it runs unkeyed, and if an entry appears in between the flow re-runs under the key. A `LockAcquisitionTimeoutError` from the new key leaves through the same `requestFailureMessage` catch as every other whole-request failure. The legacy `DELETE …/audio/previous` and `POST …/audio/previous/restore` call the same audio functions and take the same key around them (main had the same race; this fixes it there too).

#### `POST …/{revisionId}/reject`

1. **Under the lock:** as accept's step 1, but the idempotence check looks for a `rejected` entry with `id` equal to this `revisionId`. An `accepted` one does not count.
2. **Outside the lock:**
   - `isGenerationActive(bookId)` → 409 `chapter_busy`. This is the same check today's route makes.
   - Run `restorePreviousAudio`. `'none'` → 409 `no_previous_audio`, and the UI offers **Keep new take**, which is accept.
   - **If it throws** → 500 `restore_failed`. The JSON is untouched. Live audio may now be missing while `.previous` is intact. **Retrying Reject is the recovery**, and accept's pre-check refuses until then.
3. **Under the lock:** re-read. Same rule as accept step 3:
   - the entry is gone and the timeline already has `rejected` for this id → 200;
   - the entry is gone otherwise → 409 `revision_gone`, writing nothing;
   - otherwise remove the entry and append `rejected`. One write, `rev + 1`.

**Residual (filed with the take-lifecycle issue):** if the audio step succeeds and step 3's write then fails, the response is 500, the entry stays, and the audio is the restored take. A retried reject gets `no_previous_audio`. Choosing Keep new take would then record `accepted` while the old take is live. Making that impossible needs the lifecycle design. It requires a JSON write failure right after a successful rename, both on the same disk.

#### `POST /api/books/{bookId}/drift/{driftId}/dismiss`

Adds the id to `dismissed`. It is idempotent and touches no audio.

#### Polls

- `GET /api/books/{bookId}/revisions` (the active-book poll) returns `RevisionsState` plus live `drift`.
- `GET /api/revisions` (bulk) returns `{byBookId:{[id]:{pending, drift}}}`, with pending read through the store.
- `computeRevisionsForBook` (`revisions.ts:125`) changes shape in step with all three of its callers, including `server/src/routes/qa-report.ts:13,30`. It returns pending even when the cast is empty (D8).

#### Errors

| Status | Cause |
|---|---|
| 404 | Unknown book, or `revision_not_found`. |
| 400 | Malformed `selection`: non-integer keys, values outside A/B, or dangerous keys as in `script-review-ledger.ts:46-52`. |
| 409 | `chapter_busy`, `no_previous_audio`, `live_audio_missing` or `revision_gone` (each body carries the current `RevisionsState` where one exists). |
| 500 | `restore_failed`: reject's audio step threw. |
| 409 (PR 2, `restore-unrecorded` only) | `has_revision`. |
| 500 | Through `requestFailureMessage` (`file-lock.ts:214`). |

The CLAUDE.md sentence "`git grep requestFailureMessage` enumerates all thirteen sites" is already stale: there are 14 call sites today, with `cast-design.ts` having two, at `:927` and `:933`. Update it to the true count after this PR's new sites: 20 in total (`git grep "requestFailureMessage("` over `server/src` non-test files), the PR adding `revision-ops.ts` ×3, `revisions.ts` ×2 and `qa-report.ts` ×1.

#### OpenAPI

Then run `npm run openapi:types`.
- Add the three routes, `RevisionsState`, and the 409/500 codes. (The `restore-unrecorded` route's OpenAPI entry lands in PR 2, with the route; see §4.)
- `Revision` gains an optional `origin`.
- `BookStateResponse.revisions` gains `timeline`, `fileId` and `rev`.
- `RevisionsResponse` takes the poll's new shape.
- Update the bulk response's description.
- `GenerationTick` gains `reviewChapter` and `reviewRecorded`. The `splice_complete` and `qa_repair_complete` inline schemas (`openapi.yaml:1850`, `:1934`) gain `reviewRecorded`, and so does the hand-written `SpliceTick` (`api.ts:647`).
- The generation request body and `QueueEntry` gain `review`.
- **Every new field is optional.** All current `RevisionsResponse` fields are optional (`api-types.ts:4933-4940`), and the mocks return partial shapes (`api.ts:1042`, `:1962-1973`). Required fields would break PR 1's frontend typecheck.

### 3. Server-derived pending

`FinalizeChapterAudioInput` (`server/src/audio/finalize-chapter-write.ts`) gains `review?: { characterId: string; triggeredBy: string } | null`:

| Value | Behaviour |
|---|---|
| `undefined` | Finalize leaves revisions.json alone. **This is PR 1's dark state.** Every caller passes it until PR 2. |
| `null` | A plain render. Drop the chapter's pending entry: its A side was just overwritten. |
| object | A review render. If `preserveExistingAsPrevious` actually preserved, upsert the chapter's single entry. Otherwise (a first render) drop any entry. |

- **Whether it preserved:** read `PreserveResult.preserved`, which `:359` currently throws away.
- **The upserted entry:** `playable:true`, `hasPreviousAudio:true`, `origin:'server'`, id `revision:<chapterId>:<epoch ms>`, `triggeredBy`, and the old/new durations. A per-recording id means a late accept of an earlier take returns 404 instead of approving a take the user never heard.
- **Placement:** the store call runs **after** finalize's last disk write: the audio rename at `:365`, the peaks, and the `state.json` write at `:398`. A throw earlier in finalize therefore never leaves an entry for a half-written take.
- **Failure is best-effort with respect to the render.** The store call is wrapped inside finalize. Errors are logged in full and surface only as `reviewRecorded: false` on the result and on the three SSE completion events (`splice_complete`, generation's `chapter_complete`, QA repair's completion). No store error text reaches an SSE body, so the lock-key path never leaks through `chapter-splice.ts:524-525`'s `fail(…message)` or its siblings.
- **Residual, filed with the lifecycle issue:** a failed upsert or drop leaves the chapter's older entry pointing at a `.previous` that was just overwritten.

**Callers in PR 2:**
- `chapter-splice.ts:492` passes `review`. Its "Loudness fix…"/"Re-record…" text moves server-side from `splice-runner-middleware.ts:76-77`.
- `chapter-qa-repair.ts:720` passes `null`.
- `generation.ts:1861` passes the job's `review`, or `null`.

**`review` on generation** (the code lands in PR 1, unused until PR 2) travels on the **persisted queue entry**:
1. the preview enqueue at `layout.tsx:2074-2083` sets it, via `enqueueQueueEntries` (`src/store/queue-thunks.ts`), **and the mock queue** (`mockQueueRequest`, `queue-thunks.ts:36`)
2. `POST /api/queue/enqueue`, adding it to the whitelist at `server/src/routes/queue.ts:105-117`
3. `enqueue()`'s whitelist (`server/src/workspace/queue-io.ts:122-139`), plus `QueueEntry`/`EnqueueInput` and OpenAPI `QueueEntry`
4. the claim in `queue-dispatcher-middleware.ts:225-276`
5. the `runner.open` spec (`queue-dispatcher-middleware.ts:266-280`), then `StreamArgs` (`api.ts:599`), then the real `streamGeneration` body builder (`api.ts:5898-5904`), then `GenerationRequestBody` and `RunningJob`
6. finalize

Two server rules apply to it:
- A request carrying `review` that does not name exactly one chapter gets a **400 before the SSE headers are flushed**. The check sits above `generation.ts:720`. The client already turns a non-OK response into `chapter_failed` plus `idle` (`api.ts:5907-5913`).
- `chapter_complete` carries `reviewChapter: true` **only for the chapter actually rendered with `review`**, never for the replayed done chapters (`generation.ts:1176-1194`).

A server test round-trips `review` through enqueue and claim into the request.

**Restructure** (`chapters-restructure.ts`) in PR 2: after its audio ops, it drops pending entries for every chapter the operation touched, whether its id changed, its content changed with the same id (split/merge), or only its slug changed (rename/refresh-titles). Their `.previous` files no longer pair with the live take.
- The drop is **best-effort**. It is logged, and its error never reaches a response. The six handlers' raw `(e as Error).message` returns (`:223, 251, 303, 334, 399, 421`) can therefore never carry a lock-key path.
- Restructure takes no other new behaviour; the lifecycle issue owns the `.previous` orphaning.

### 4. Client (PR 2)

#### API (`src/lib/api.ts`)

- Add `acceptRevision`, `rejectRevision` and `dismissDrift`, each real and mock. The mocks apply the store's rules to `MOCK_BOOK_STATES` (`api.ts:917`).
- The mock fixture's seeded entry gets `origin:'server'`.
- `mockPollRevisions` reads `MOCK_BOOK_STATES` (D7).
- **The background bulk poll gets a catch** (D9, a pre-existing defect found while planning PR 1).
  - **The defect:** `layout.tsx` ~1153-1158 calls `api.pollRevisionsBulk(…).then(…)` with **no catch**. One book whose revisions.json makes the bulk route 500 is therefore a silent unhandled rejection that stalls the background drift badges of **every other** book.
  - **Status today:** main already does this for an unparseable file in a cast book. PR 1 adds one newly reachable trigger, a cast book whose file has a non-object top level. (A book with no confirmed cast never enters the bulk request, `layout.tsx:1137-1146`.)
  - **The fix:** catch each poll, and log or toast once (deduped).
- `mockStreamSplice` records pending as finalize does, takes `bookId`, and takes a test-controllable delay.
- **`mockStreamGeneration`** (`api.ts:1625`) records pending for a `review` request exactly as finalize does. For a first render it records nothing. It also emits `reviewChapter:true` on that chapter's `chapter_complete`.
- Mock book state gains `previousChapterIds: number[]`, mirroring `.previous` on disk.
  - The mock splice and the mock review generation add the chapter **only when it already had audio**. A first render adds nothing.
  - Mock accept removes it.
  - Mock reject and the mock `restore-unrecorded` return `'restored'` and **remove it** when the chapter is present, `'none'` otherwise.
- A window hook, **`window.__mockRevisions`** (`seed(bookId, {state, previousChapterIds})`, `get(bookId)`), installed in mock mode next to the existing `window.__mockQueue` (`main.tsx:61`), lets `e2e/marketing/scenes.ts` and the Playwright specs seed `MOCK_BOOK_STATES` (`api.ts:917`).
- Remove `acceptChapterRevision` and `rejectChapterRevision`.

#### Revisions slice: a cache

`src/store/revisions-slice.ts` keeps `pending`, `drift`, `dismissed`, `acceptedSelections`, `timeline`, `loaded`, `bookId`, `fileId` and `rev`.

**Writers:**
- `hydrate({bookId, state})` adopts unconditionally when the book differs **or the `fileId` differs (null included)**. That covers a book deleted and re-imported under its deterministic id (`paths.ts:123-124`), whose file reads `fileId: null` (the book DELETE removes the directory, `book-state.ts:1563-1571`). With the same `fileId`, it follows the `rev` rule, so a slow book-open read cannot drop an entry recorded after it. That would otherwise trip the vanishing-entry watcher.
- **Reopening a book always re-hydrates revisions** (one GET). The reopen short-circuit no longer applies to revisions, so a delete and re-import done in another tab is picked up on reopen.
- **Book delete** (`routes/index.tsx:146-158`, which today dispatches `bookWiped`) dispatches `revisions/forgetBook(bookId)`. That resets the cache if it holds that book.
- `applyServerState` and `applyPoll`:
  - **Callers dispatch only payloads whose `bookId` equals the current `ui.stage.bookId`**, read at dispatch time. That covers the thunks, the active poll, and the runners' refetches, which use the active book, never "the cached book".
  - The reducer adopts a different `bookId`.
  - For the same book:
    - **`fileId` order:** `null` is older than any non-null id. Two non-null ids compare by their zero-padded string, which orders by epoch, with the random suffix breaking a same-millisecond tie. A payload with a **newer** `fileId` adopts. That covers a legacy book's first op after PR 2 (null → id) and every reset. An older one is ignored, so a late response from before a reset can't win. A backward step of the server clock between two mints is not defended against; a page reload recovers;
    - a poll or op response with `fileId: null` while the cache holds a non-null `fileId` is **ignored** by the order above. The store never deletes, it resets (§1), so this is either a late legacy read or a book deleted outside the store. The delete case is handled by `forgetBook` in this tab, and by the always-re-hydrate on reopen in another tab;
    - otherwise, with equal `fileId`s (null and null included), it ignores `state.rev < cache.rev`.
- `applyDismiss({bookId, driftId, state})`:
  - always removes that event from `s.drift`, whatever book is cached;
  - when `bookId` is the active book, it also applies `state` through `applyServerState`'s rule. A foreign book's dismiss therefore can't touch the active book's `rev` or `dismissed`, and out-of-order responses are handled by the `rev` rule.
- Bulk dismiss (`drift-report.tsx:539`, `:634`) fires its POSTs concurrently from a synchronous loop. The store lock serialises the writes and the `rev` rule orders the responses. It costs N small file writes where today it was one debounced PUT, which is acceptable for a user-driven action.
- `applyBackgroundPoll` is unchanged.

**Selectors return empty** for `pending`, `timeline` and `acceptedSelections` when `cache.bookId` ≠ the active book. The raw readers move onto these selectors: `layout.tsx:195`, `src/modals/revision-timeline-modal.tsx:56`. Layout's reload short-circuit, gated on `hydratedFor` (`layout.tsx:202`, `:787-845`), keeps short-circuiting the other slices, but **always issues the revisions hydrate** (see above). The "next hydrate adopts" claim after replace/reparse no longer depends on `manuscriptActions.reset()` (`routes/index.tsx:195, 251`) defeating the short-circuit.

**Delete:**
- `hydratedFor`, `windowActions`, `recordIfUnhydrated`, `replayRecorded`;
- `bookScopeChanged`, `bookWiped`, `persistPendingAfterHydrateMerge`;
- `enqueuePending`, `markRevisionPlayable`;
- the reducer halves of `acceptRevision`, `rejectRevision` and `dismissDrift`;
- `acceptAllPending`, `rejectAllPending`, `rolledBack`;
- `src/store/revisions-scope-middleware.ts` and its wiring in `src/store/index.ts`;

| Dispatch site | Change |
|---|---|
| `src/routes/index.tsx:155` (`bookWiped` on book delete) | becomes `revisions/forgetBook` |
| `src/routes/index.tsx:196,252` (`bookWiped` on replace/reparse) | removed: the server resets the file, and the next hydrate adopts it |
| `e2e/profile-regen-preview.spec.ts:96-101` (phantom workaround) | removed |
| `e2e/marketing/scenes.ts:1060,1087` | seed mock state instead |
| `src/store/generation-stream-middleware.ts:169-179` (preview gate) | replaced by `chapters/previewChapterComplete` |
| `src/components/layout.tsx:202`, `:787-845` (`hydratedFor`) | re-gated as above |
| `hydrateFromBookState` | replaced by `hydrate` |
| `src/components/layout.tsx:1731` (`onOpenRevisions` → boolean `setShowRevisionPlayer`) | `ui.showRevisionPlayer` becomes `ui.openRevision: { kind: 'server', revisionId } or { kind: 'preview-stub' } or null` (D6) |
| `src/store/generation-stream-runner.ts:84` (`StreamRunnerStore.revisions` type) | removed: the runner no longer reads revisions |
| `e2e/character-splice.spec.ts:102-105` (reads `pending.length` once) | waits for the post-`splice_complete` refetch |

#### Persistence middleware

- Remove the nine `revisions/*` rules, `revisionsPatch` (`:313`) and the revisions hydrate gate (`:486-490`).
- The `${bookId}:${slice}` flush key and flush-on-book-change stay; every persisted slice shares them.

#### Thunks (`src/store/revisions-thunks.ts`): confirm, then apply

- `acceptRevisionOp` and `rejectRevisionOp` call their route, then `applyServerState`.
- `dismissDriftOp` posts to the event's own book, then `applyDismiss`.

| Response | UI |
|---|---|
| `chapter_busy` | Toast: "This chapter is busy — try again when it finishes". |
| `no_previous_audio` | "Original audio not preserved", with **Keep new take**. |
| `revision_not_found` / `revision_gone` | "This take was replaced by a newer render", then apply the returned state or refetch. |
| `live_audio_missing` | Error toast: "This chapter's current audio is missing. Reject restores the earlier take; re-rendering the chapter replaces it". Approve stays refused. |
| `restore_failed` | Error toast "Couldn't restore the original — try Reject again". Refetch and keep the entry; Reject stays enabled. |
| anything else | Toast; the cache is unchanged. |

#### Layout (`src/components/layout.tsx`)

- **Book-open hydrate** (`:825-925`) dispatches `hydrate`. The `persistPendingAfterHydrateMerge` follow-up and the revisions retry loop go; the next poll repairs a failed read.
- **Accept** (`:2485-2527`) and **reject** (`:2549-2568`) dispatch the thunks.
  - The player releases both `<audio>` elements first, as today.
  - The preview side effects run **only after success**: drop the preview, add the change-log entry, fan out the remaining chapters.
- **Dismiss** (`:2199`) dispatches `dismissDriftOp`.
- **The active poll** (`:1108-1125`) dispatches `applyPoll`.
- **The A/B player opens a specific entry** (D6), via `ui.openRevision`. If a `server` entry it shows disappears from the cache **while `ui.revisionOpInFlight` is false** (another tab, or a poll), and `previewRegen` is set, the preview is cleared with a toast "This preview was resolved elsewhere", so it is never left stranded. The thunks set `ui.revisionOpInFlight` for the op's duration and **close the player themselves** (clearing `ui.openRevision`) on every outcome that removes the entry: success, `revision_gone`, `revision_not_found`. On those error outcomes they also clear `previewRegen` with their own single toast. The watcher therefore never fires on the user's own op, and a failed op never leaves the player stranded. The fan-out uses the `previewRegen` captured at click time, as `layout.tsx:2494` does today.

**`PreviewRegenCtx`** (`src/store/ui-slice.ts:22-33`) gains `bookId`, and the fan-out uses it. It stays transient: after a reload, Approve does not fan out, which is today's behaviour and is stated in the regression plan.

**`src/views/revision-diff.tsx`** (which reads `revision.playable` at `:72,187,256,260,281,324`):
- a `rendering` prop drives "Rendering new take…";
- **Keep new take** is added;
- a `busy` prop disables the buttons while an op is in flight.

**Splice slice** (`src/store/splice-slice.ts:31-45`) gains `inFlightChapters: {bookId, chapterId}[]`, keyed by book because chapter ids repeat across books. The runner maintains it, and it is the source of "Rendering new take…".

#### Runners

**`splice-runner-middleware.ts`**:
- drop its pending dispatches (`:68-70`, `:123-124`);
- maintain `inFlightChapters`;
- on `splice_complete` for the **active** book, refetch;
- on `reviewRecorded:false`, toast "The new take is live, but its A/B review couldn't be saved".

**`generation-stream-runner.ts`** dispatches `chapters/previewChapterComplete({bookId, chapterId, reviewRecorded})` only for a `chapter_complete` with `reviewChapter: true`. It does this for any book. `handleTickFor` already runs for every book (`:356`); today's `markRevisionPlayable` is the part gated on the cached book (`:413`).
- **Active book:** the middleware refetches and opens the player on that chapter's entry.
- **`reviewRecorded:false`, or a refetch that succeeded and has no entry for the chapter** (a first render, a failed preserve): the player opens on a **preview stub**. A refetch that **failed** does not open a stub straight away: the middleware retries once. If that also fails, it opens the stub anyway, as main always does, and sets `hasPreviousAudio` from the metadata check below. The preview is never left without a player.
  - **Where it lives:** in `ui.previewRegen.stub`, **not** in the revisions cache. Polls and `applyServerState` never touch it. It is never sent to the server.
  - **How it's routed:** the player is opened with `ui.openRevision = { kind: 'preview-stub' }`. Routing is by that explicit `kind`, never by id or by a missing `origin`, so a legacy on-disk `revision:<ch>:<char>` entry is never mistaken for a stub.
  - **What it shows:** it is built by today's builder (`build-pending-revision.ts`, renamed `buildPreviewStub`). Its stale docstring claim (`:8-12`, `:49-51`) is corrected. **Before opening**, the middleware asks whether `.previous` exists, using the existing previous-audio metadata GET (`chapter-audio.ts:286-313`; `api.getChapterAudioPrevious` returns `null` on 404, `api.ts:10195-10210`), and sets `hasPreviousAudio` from the answer. If that GET throws, `hasPreviousAudio` is `false`, the conservative choice: Reject then just drops the preview. The mock `mockGetChapterAudioPrevious` (`api.ts:1892-1902`) returns `null` unless the chapter is in `previousChapterIds`. When it is false, A shows "Original audio not preserved" (`revision-diff.tsx:71`, `:244-251`). That flag also decides the Reject branch below.
  - **Approve / Keep new take:** runs only the preview side effects (fan-out, change-log entry) and issues no revisions op. A `.previous` left behind is harmless **once the fsck m4a/ogg fix has merged**: the next render overwrites it, and the fixed fsck promotes it only when no live audio of any extension exists. **PR 2 must merge after that fix.**
  - **Reject & re-adjust:**
    - When `hasPreviousAudio` is false, it just drops the preview.
    - When `hasPreviousAudio` is true (the `reviewRecorded:false` case, where preserve did succeed), it calls the narrow new route **`POST /api/books/{bookId}/chapters/{chapterId}/audio/previous/restore-unrecorded`**:

      | Outcome | Client |
      |---|---|
      | 204 | Drop the preview. |
      | 404 (no `.previous`) | Drop the preview; nothing to restore. |
      | 409 `has_revision` | Toast "This chapter has an older pending review — resolve it from the chapter's review first". Keep the preview open. |
      | 409 `chapter_busy` | Toast "This chapter is busy — try again when it finishes". Keep the preview open. |
      | 500 | Error toast. Keep the preview open so Reject can be retried. |
  - **The `restore-unrecorded` route** lands in **PR 2**, with its OpenAPI entry, `api.restorePreviousUnrecorded`, a mock, and a paired server test.
    - It keeps today's restore route order: the `isGenerationActive` 409 first, then the chapter parse and book/chapter lookups with their 404s.
    - It returns **409 `has_revision` if revisions.json has a pending entry for that chapter**, read lock-free. That entry must go through the recorded reject. This is a check-then-act guard against the common case, not a fence. A splice finalizing between the check and the restore is the same unfenced class as today's restore route, filed with the lifecycle issue.
    - The mock applies the same `has_revision` rule.
    - It then runs `restorePreviousAudio`: `'restored'` → 204, `'none'` → 404, a throw → 500.
    - It never writes revisions.json.
  - When `reviewRecorded:false` and an older stale entry for the chapter survives, the stub is opened anyway. The stale entry stays in the list, and its accept/reject follows the normal rules.
- **Otherwise:** toast "Preview ready in ‹book›".
- Its `markRevisionPlayable` dispatch is removed.

## Compatibility and the two PRs

**PR 1: the server, dark.** §1–§3 land, with these exceptions:
- every finalize caller passes `review: undefined`;
- restructure's pending drop is not wired;
- the old routes call the extracted audio functions, with today's status codes and order;
- `PUT /state` with `slice:'revisions'` is still accepted;
- `GET /state` returns revisions.json **raw**, so the old client's `hydrateFromBookState` still sees `drift` (`revisions-slice.ts:396-402`).

The new routes and the store exist but nothing calls them. The PR 1 changes an old client could observe (the plan's Reversibility list, `docs/features/archive/285-revisions-server-ops.md`):
- reparse/replace **reset** the file under the lock instead of deleting it — observably the same: the old client's hydrate spreads the payload (`layout.tsx:915`) and an empty file reads like a missing one;
- reparse/replace **refuse** a newer-schema revisions.json with a 500 **before** deleting or writing anything (main deleted it);
- the single-book poll, the bulk poll and qa-report answer 500 for an unparseable revisions.json even when the book has no cast (main returned early and answered 200), for a newer-schema one cast or not (main answered 200), and — accepted, new — for valid JSON whose top level is not a plain object (`null`, `[]`, a string, a number), cast or not (main read every field as empty and answered 200); because the bulk route maps every book through one `Promise.all`, one such book fails the whole bulk response — the blast radius main already has for an unparseable file in a cast book;
- D8 (pending with an empty cast) and the poll's extra fields, which the old `applyPoll`/`applyBackgroundPoll` ignore (`revisions-slice.ts:318-331`);
- three new, uncalled routes (accept, reject, dismiss).

**Invariant on `main` between PR 1 and PR 2: the client is the only writer of `pending`.**

**PR 2: the client cutover.** All of §4, plus:
- callers pass `review`/`null`;
- the restructure drop is wired;
- `GET /state` is normalised;
- `PUT slice:'revisions'` returns **400 `revisions_server_owned`**;
- the two old routes return **410 `moved`**, never 404: the old client's `acceptChapterRevision` treats 404 as success (`api.ts:10218-10221`);
- **the bulk route `GET /api/revisions` isolates per-book failures** (D9).
  - A book whose computation throws is skipped, and its id goes into an `errors` map (`{ byBookId, errors: { [bookId]: string } }`; curated through `requestFailureMessage`, OpenAPI updated). One bad file therefore no longer blanks every other book.
  - It lands with the client catch above. PR 1 keeps today's whole-response 500 so that it changes nothing observable beyond its stated list.

On rollout, an old tab's revisions PUT gets a 400 that is only `console.error`-logged (revisions has no `TOAST_ON_PERSIST_FAILURE` handler, `persistence-middleware.ts:416-417`). Its accept/reject get a 410, which toasts. Disk is unchanged either way. Files on disk are normalised on read. Historically lost entries are not recreated.

## Testing

Every behavioural item has a paired test, mutation-checked: revert the fix and observe red.

### PR 1

**Store:**
- each op, including idempotent retries; a reject does not treat an `accepted` timeline entry as its own;
- **the JSON is untouched when reject is refused as busy, finds no `.previous`, or its audio step throws**;
- **accept refuses with `live_audio_missing` after a restore that threw mid-way**, `.previous` still exists afterwards, and a retried reject then succeeds. Accept with neither file proceeds and clears the entry;
- reparse and replace reset the file to a new `fileId`; they never delete it;
- step 3 writes nothing and returns `revision_gone` when the entry vanished between steps 1 and 3. Cover a concurrent accept, a newer upsert and a reset; nothing may be written into a reset file;
- an entry whose chapter no longer exists is dropped and returns 404;
- lock serialisation: accept racing `recordPending` on one book, in both orders;
- normalisation;
- `fileId`/`rev`;
- `selection` validation;
- a reparse reset while an op waits for its final write: the op returns `revision_gone` and writes nothing into the reset file.

**Audio extraction:** the old routes' existing tests pass unchanged against the extracted functions. Add tests for any branch they don't cover.

**Finalize:**
- the `review` tri-state, keyed on `preserved`;
- a store failure → `reviewRecorded:false`, with no store text in any SSE body;
- a test over the three call sites asserting they pass `undefined`.

**Routes:**
- status codes;
- a curated 500 on a lock timeout;
- pending with an empty cast;
- `qa-report` unaffected;
- `review` round-trips through enqueue and claim;
- a multi-chapter `review` gets 400 before SSE;
- `reviewChapter` set only on the rendered chapter.

### PR 2

**Client:**
- the cache rules (foreign book, `fileId`/`rev`, null `fileId`, `applyDismiss` across books, rev monotonic);
- selectors empty for a non-active book;
- every thunk outcome;
- preview side effects only on success, with the fan-out under `previewRegen.bookId`;
- **no revisions PUT is ever sent**, asserted over every `putBookState` call;
- the player opens the requested entry;
- `previewChapterComplete` only on `reviewChapter`, and for a non-viewed book;
- the mock/real contract test;
- the mock poll reads per-book state;
- `applyDismiss` for a foreign book leaves the active book's `rev` and `dismissed` unchanged;
- `fileId` order: null → id adopts (a legacy book's first op), an older id is ignored, and a same-millisecond tie breaks deterministically;
- a null-`fileId` poll is ignored over a non-null cache, while a hydrate with a different `fileId` (null included) adopts, and a same-`fileId` stale hydrate does not drop a newer entry;
- reopening a book re-hydrates revisions;
- the stub's Reject handles each `restore-unrecorded` outcome per the table; a doubly-failed refetch still opens the stub;
- `revision_gone` on an open preview closes the player and clears `previewRegen` with exactly one toast;
- delete → re-import under the same bookId shows a clean cache;
- an older-epoch `fileId` is ignored after a reset;
- `restore-unrecorded` returns `has_revision` when a server entry exists for the chapter;
- a failed refetch at preview completion does not open a stub;
- the stub's `hasPreviousAudio` comes from the metadata check;
- the user's own Approve does not fire the "resolved elsewhere" toast;
- the preview stub survives polls and refetches, Approve on it makes no revisions call, and Reject on it calls `restore-unrecorded`;
- a vanishing `server` entry under an open preview clears `previewRegen`;
- mock generation records pending for `review` and emits `reviewChapter`.
- a failing bulk poll is caught: no unhandled rejection, and at most one log or toast. The other books' drift is still applied from a partial `byBookId` (D9).

**Server switches:**
- each caller's `review` value;
- the bulk route isolates a throwing book: the others are still returned, and the bad one appears in `errors` with a curated message (D9);
- the restructure drop for id-changed, split/merge and rename, best-effort, with no message leak;
- the 400 and 410;
- `GET /state` normalised.

**e2e (mock):**
- Fix-audio on A with a controlled delay → switch to B → completion → back to A: the prompt is present and playable (#3397);
- `profile-regen-preview.spec.ts` passes without its workaround.

**On-box acceptance** (a register row owed by PR 2; real sidecar, real book):
- splice → switch books → the prompt appears;
- accept → `.previous` is gone;
- re-splice → reject → the original audio returns;
- reject during generation → 409, and pending is unchanged.

## Delivery

- **PR 1:** branch `fix/server-3400-revisions-server-ops` (this worktree), `Refs #3400`, `Refs #3397`.
- **PR 2:** a new branch from `main` after PR 1 merges, `Closes #3400`, `Closes #3397`.
- **PR 1 also adds:**
  - the regression plan `docs/features/archive/285-revisions-server-ops.md` and its INDEX entry;
  - the two CLAUDE.md sentence updates (the lock order and the `requestFailureMessage` count);
  - release notes. PR 1 carries one technical, operator-facing entry in `docs/release-notes-next.md` (reparse/replace refuse a newer-schema revisions.json before touching anything, and otherwise reset it rather than delete it; the polls and QA report answer 500 where they used to answer 200 — an unparseable file in a book with no confirmed cast, a newer-schema file, or a non-object top level — and one such book fails the whole bulk poll; three unused revisions routes) plus one user-facing `RELEASE_NOTES.md` line carrying only the forward-looking newer-version refusal (no user can reach it until a later version writes `schema: 2`). The bulk-poll side effect is technical-only: main already stalls the bulk poll on an unparseable file in a cast book; a book with no confirmed cast never enters the bulk request (`layout.tsx:1137-1146`); so the only newly reachable trigger is a cast book whose file has a non-object top level. Say so in the PR.
- **PR 2 also adds:** release notes, and the on-box register row on all three surfaces.
- **Before PR 1 starts:**
  - file the take-lifecycle design issue, carrying the passes' findings and this spec's named residuals;
  - file the fsck fix's issue and dispatch the fix.
- **PR 2 depends on the fsck fix (#3457) being merged** (the stub-Approve case above).
- **Expected size:** PR 1 about 6 children plus verify, PR 2 about 7 plus verify.
