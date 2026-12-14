---
status: active
shipped: null
owner: null
---

# Chapter take lifecycle: one module owns a chapter's live and `.previous` audio

> Status: Phases 1-4 shipped; on-box rows A140 and A142 owed
> Key files: `server/src/workspace/chapter-take.ts`, `server/src/workspace/take-fields.ts`, `server/src/workspace/book-dir-key.ts`, `server/src/routes/take-commit.ts`, `server/src/routes/generation-chapter-start.ts`, `server/src/routes/revision-ops.ts`, `server/src/workspace/revisions-store.ts`, `server/src/audio/render-integrity/aggregate.ts`, `server/src/workspace/book-op-lock.ts`, `server/src/workspace/scan.ts`
> URL surface: none directly; the A/B player (`#/books/<id>/listen`) reads the previous take through `GET /api/books/{bookId}/chapters/{chapterId}/audio/previous.<ext>`
> OpenAPI ops: the previous-take audio route and the chapter-audio meta URL (`urlSuffix`); `PUT /api/books/{bookId}/state` gains `slug_bound` and `take_repair_pending` refusals; `POST /api/books/{bookId}/backups/restore` gains `take_repair_pending`; `POST /api/books/{bookId}/chapters/{chapterId}/exclude` gains `take_repair_pending` (409) and a curated 500; Reject and `restore-unrecorded` gain `book_busy` (409) while an export runs; the chapters-restructure route's 500 answers one fixed sentence when audio is left to finish in the background; the `chapter_failed` frames of generation, splice and audio-QA repair gain `code: take_repair_pending` / `take_details_pending` (the latter also carries `revisionId`, the A/B entry id the saved take owes, #5034); pending review entries gain `takeId` / `previousTakeId` / `previousRenderedAt`; Accept no longer answers `live_audio_missing`

- Spec: [`docs/superpowers/specs/2026-11-13-chapter-take-lifecycle-design.md`](../superpowers/specs/2026-11-13-chapter-take-lifecycle-design.md) (revision 11, owner-approved, PR #4189). It is the design of record, and every owner decision in it is binding.
- Issue: #3456. Phase parents: #4319 (Phase 1), #4320 (Phase 2), #4321 (Phase 3), #4324 (Phase 4).

This is the durable regression plan for the whole #3456 lifecycle. It covers Phases 1-4.

## Benefit / Rationale

- **User:** Reject restores the original take correctly on M4A and Opus books. Before Phase 1 the preserved take was always named `.previous.mp3` whatever its real format, so a Reject on a non-mp3 book could bring back a misnamed file.
- **Technical:** every take path, every take mutation and every take field in `state.json` has one owner. Duplicate or misnamed audio resolves to one live take, and the rest is quarantined, never deleted.
- **Architectural:** the take's identity (`takeId`), naming (real `.previous.<ext>`), liveness (`chapterAudioExists`) and lazy migration are settled before Phases 2-4 add the commit protocol on top. A guard test stops new take paths growing outside the module.

## Architectural impact

- **New seams:** `server/src/workspace/chapter-take.ts` (the module) and its leaf `server/src/workspace/take-fields.ts` (R10-2), which holds what `scan.ts` needs. `withBookOpAtDir` hands its callback a book-op handle, and an unaddressed-directory set lands with it.
- **Invariants preserved:** `check:cycles` passes against the unchanged `server/madge-cycles-allowlist.json`. `scan.ts` and every module it reaches take take-names only from `take-fields.ts`, never from `chapter-take.ts`.
- **Migration story:** lazy, per chapter, and idempotent. The boot fsck and Accept/Reject/restore-unrecorded run the same per-chapter reconcile. The boot fsck walks every chapter of every book, so the first boot gives every rendered take an id (segments, embeddings, `state.json` `audioTakeId`), renames a wrong-named audio file, quarantines a duplicate live file under `audio/.orphaned/`, and fills any absent take member of `state.json`. It rewrites no existing `state.json` take value on a healthy chapter, and a clean mp3 book behaves as before.
- **Reversibility:** reverting the PR leaves `takeId` fields that older code ignores. It does not undo the files Phase 1 moved: a renamed live file keeps its real extension, a quarantined duplicate stays under `audio/.orphaned/`, and a `.previous.m4a` or `.previous.ogg` written since is not read by older code, which probes `.previous.mp3` only. A legacy `<slug>.previous.mp3` is still read.

## Invariants to preserve (Phase 1)

1. **One take module.** `chapter-take.ts` plus its leaf `take-fields.ts` own every take path, take mutation and take field. Enforced by the guard allowlist.
2. **A `takeId` is minted lazily** (16 base32 characters, `a-z2-7`) at the boot check and at Accept/Reject, by `ensureTakeIdentity`. It is idempotent, and it is written to the segments and the embeddings, then mirrored into `state.json`.
3. **Real `.previous.<ext>` naming end to end:** preserve, restore, accept, the fsck, restructure's moves and the A-side routes all use the take's real extension.
4. **Multi-live and wrong-name files are resolved, or quarantined to `audio/.orphaned/`, never deleted.** A reparse keeps `.orphaned/`.
5. **The legacy-reject re-stamp.** A take restored by an old Reject, which left stale take fields, is re-stamped from its segments.
6. **`TAKE_STATE_FIELDS` is the single list** (`duration`, `audioModelKey`, `audioEngines`, `audioRenderedAt`, `audioQa`, `audioTakeId`). The PUT strips a client `audioTakeId`; restructure's carry and the analysis persist's carry use the same list.
7. **The PUT's `slug_bound` refusals.** A state save that would separate a chapter from its audio is refused with 409.
8. **The guard.** No take path is built outside the module except the allowlisted, counted sites.
9. **A mp3 book without any of the above problems behaves exactly as before** (no behaviour change for a clean mp3 book).

## Invariants to preserve (Phase 2, the commit protocol)

10. **Stage first, then one journalled commit.** `prepareTake` writes every part of the new take under staged names; QA repair's embeddings and verdict patches are staged inputs. `commitTake` writes its journal before it moves a live file, and unlinks no take part before cleanup.
11. **The `installed` write is the commit point.** A failure before it rolls back to the old take. From it on the take is committed: a later failure is parked, the remaining steps run, the journal is kept while it still owes a write, and the A/B review record is made only after a successful `state.json` stamp. Replay never installs a staged take forward.
12. **A committed take is never recorded as a failed render.** The job answers `take_details_pending`, replays the journal once, and persists no `generationState: 'failed'`. The answer is a `chapter_failed` frame with that code; on that frame the client shows the chapter as done, as a reload does, with no Retry and outside the failure streak, shows the server's sentence once as a neutral notice, re-reads the chapter's audio so Listen plays the new take, and treats a splice or QA repair that ends this way as a success (#5034). A preview (A/B review) chapter that ends this way stays the preview: the client opens its A/B entry if the replay recorded it, and when the refetch finds none, or fails twice (the replay is best-effort, so a persistent cause leaves none; a stub is never opened for a `take_details_pending` preview, even once its owed entry was seen and a later refetch fails twice (#5399), while a `recorded` preview still opens OD23's stub: the owner's ruling (b) on #5306 is to keep waiting, and a stub's Reject would now replay first and answer 409 `has_revision`, the wrong copy for the preview's own entry, or the curated 500), it keeps the preview, so the remaining chapters are not cancelled, shows no "resolved elsewhere" notice, and looks for the entry again on the next arrival at the book. Only an entry that was seen and is then gone is dropped as resolved elsewhere (OD29); "seen" is the first time the active cache holds exactly the entry the frame named. The server puts that entry's id on the frame (`revisionId`, `revision:<chapterId>:<takeId>`) only when an entry is actually owed (a review was asked for AND a take became previous: a first render of the chapter, a render without review, and a QA repair owe none) and the client keeps it in `completed.owedEntryId`; a `recorded` `chapter_complete` names the entry it recorded the same way (#5396), so an ordinary voice-change preview owns that entry too and is dropped as resolved elsewhere only when that entry vanishes; nothing is read at the frame, so an entry the replay or the commit recorded before the frame (the cleanup-only path records it before the frame) is simply found when the book's cache next holds it. A frame that owes none says `reviewOutcome: 'none'` instead (owner decision 2026-12-06, #5324 pass 6), and a preview ending that way is a normal 'none' completion: it opens the stub, which has no entry of its own to collide with. The flag clears by the refetch or by Layout's poll (`revision-player-middleware.ts`), the preview opens that entry and no other, and its Status-pill reopen, preview-mode Approve fan-out and Reject drop in Layout compare the entry id too (an older undecided entry for the chapter is never adopted, and a later one, a splice's, is never adopted once the owed one is gone), and the preview is dropped only when that entry itself leaves the cache. One known edge: when a `recorded` preview's OD23 stub is already open and its own entry is then replaced by a newer one (a splice in another tab, `recordPending` swapping the entry), only the owed entry replaces the stub, and rule 3 does not run for a stub player, so nothing in that visit resolves it: the player stays, and the stub's Reject goes to `restore-unrecorded`, which answers 409 `has_revision` (the newer entry is pending) and shows the "older pending review" copy for what is the newer entry (the wrong copy above). It takes a doubly-failed refetch plus a same-chapter write from elsewhere, and the next arrival at the book resolves it: `openPreview`'s refetch finds the owed entry absent and drops the preview (OD29). A failed accept or reject (`revision_gone` / `revision_not_found`) drops the preview only when the failed entry is the preview's own (#5400; a preview still rendering, with no `completed` yet, owns no entry, so no failed entry and no vanished one drops it). The same holds in Layout: `isPreviewEntry` itself returns false for a preview with no `completed`, so while the preview renders, the Status-pill reopen, the player's mode, the preview-mode Approve fan-out and the Reject drop all treat every entry of its chapter as foreign (an older entry opened from the pill is in plain review mode, and approving or rejecting it neither fans the voice change out nor clears the preview). The consequence: an entry the commit records before its frame arrives (the cleanup-only path) is shown in review mode until `chapter_complete` lands, and approving it in that window accepts it without the fan-out; the frame then lands with `owedEntryId` naming the accepted entry, the refetch no longer finds it, and the preview is dropped as resolved elsewhere (OD29), so the rest of the book is not regenerated and the notice blames another tab (ruling (a): a preview that has not completed owns no entry, so nothing in that window ties the approval to the preview), and when the entry open in the A/B player is swapped for another pending entry of the same chapter, the player switches to the surviving entry instead of closing (#5396). A frame with neither field (an older server) keeps the preview waiting for good (ruling (b)): it is left by Approve or Reject of a shown entry, `revision_gone`, a re-run, excluding the chapter, a restructure, or a reload. An off-book end shows no "Preview ready" toast. The frame clears a stale no-text skip flag, but `getChapterAudio` returns only the duration, so the engine-drift and Suspect badges keep the replaced take's values until the next reload.
13. **A long job holds `book-op` only in short spans.** A render replays the chapter's journals and reads the live take's id before synthesis; a splice or QA repair reads its base take right after registration; the commit is its own span. A commit that finds `book-op` busy or a file held waits between spans over the same staged set (render: until the no-progress watchdog, `CHAPTER_NO_PROGRESS_MS`; splice and QA repair: the same ceiling). A record step gets three attempts.
14. **A partial writer commits onto its base or not at all** ("the chapter changed while this ran; retry"). A full render that another render of the chapter overtook keeps the take it started from as the previous one. Starting a chapter's render aborts that chapter's splice or QA repair, per chapter.
15. **Leftover journals are classed by the step that failed, never by the error's `code`.** A move step answers `take_repair_pending` where the entry point has that answer; a record step answers a curated, path-free error. A commit supersedes only a `commit` or `replace` journal whose moves are all done, and at most one unsuperseded journal exists per slug.
16. **Whole-book writers settle journals before they write.** Backup restore replays book and chapter journals before it swaps `state.json`, then re-derives each chapter's take fields after it releases `book`. A bundle overwrite replays before it takes the path claim, then installs each carried take through `replaceTakesFromBundle`, which discards both local takes and drops the pending review entry. A state `PUT` that sends `chapters` finishes the book-wide journals first (Phase 2 writes none, and this route does not replay chapter journals).
17. **The sweep never touches a slug a journal names.** Otherwise it unlinks temp files and abandoned staged parts, and moves journal-less discards, `*.stale` files and an orphan `<slug>.previous.segments.json` to `audio/.orphaned/`.
18. **The scan heal skips a journal-named slug** (`journalNamedSlugs`, in the leaf `take-fields.ts`).
19. **Score passes.** A trigger that finds a pass in flight is queued by the run's model key. A splice or QA repair pass, and every queued pass, never reconciles the Qwen tiers; a resume pass reconciles only when no render, splice or repair ran around it.
20. **Waiters outlast a slow commit.** Job registration and the listen-progress and listen-stats autosaves retry a pre-entry `book-op` timeout (three attempts). A retried listen-progress write with no `listenedAt` is ordered by when the server received it.
21. **A splice or QA repair registers before it reads (H7).** `registerSplice` precedes the base read, every exit releases the slot, and `abortInFlightChapterJob` runs only after validation and never once the job is displaced. A dry-run scan takes no slot. Snapshots are carried forward from the base read's segments file.
22. **Replay settles the slug.** `reconcileSlug` lists and replays again after each roll-back; commit step 0 runs `reconcileBook` and the sweep before the migration; an E15 "neither copy" decision is written to the journal (`lost[].undecided`) before either copy moves. A rollback records each finished undo step in the journal (`undoDone`: `uninstall`, `preserve`, `discard`), the commit's own rollback included, before the old previous take goes back to `.previous.*`; a replay of a journal that stayed on disk skips those steps, so it never renames, quarantines or installs what now sits there as the live part.
22a. **Include settles the slug first.** An include (`excluded: false`) runs `reconcileBookForEntry` and a replay-only `reconcileSlugForEntry` before its `state.json` write, so a drop journal left at `installed` rolls forward (excluding) before the user's include lands, never after it. A journal stuck on a move step answers `take_repair_pending`, any other failure a curated 500, and nothing is written.
22b. **A drop journal names its chapter by uuid; a merge or split settles it first.** A drop journal finds its chapter by the `uuid` it recorded (the slug only for an older journal without one), so a chapter that now holds its slug or id is not it, and a reorder gives its pending entry back to the right id. A merge (and a split) keeps the first member's uuid on the survivor, which the uuid cannot tell apart from the dropped chapter, so step 0 replays the slug journals of every chapter the op regroups, next to the bulk include's, before the second plan build. A journal stuck on a move step refuses the op with `take_repair_pending` and nothing is written. The settle writes `excluded` to state.json, so the restructure takes `excluded` from state when it builds its hints (as it does `title`), and the drop replay puts the same row into the live record the way the exclude route does: a split or merge, or a reorder after a chapter-start replay, keeps the dropped chapter excluded. When the record is cold, the exclude route and the drop replay evict it instead, so a hydrate that read `state.json` before the write re-reads rather than caching the old `excluded` (#5439).
23. **The fsck and journals.** It quarantines every unsuperseded journal of a conflicting slug, never promotes a journal-named chapter, and replays or quarantines the journals of a slug `state.json` no longer lists.
24. **Quick ops and the bundle overwrite answer by class.** Accept, Reject, restore-unrecorded and a refused overwrite answer 409 `take_repair_pending` (move step) or a fixed, path-free 500 (record step, conflict).

## Invariants to preserve (Phase 3: fidelity, retry recognition, scoring)

25. **Reject and `restore-unrecorded` restore through one journalled `restoreTake`** (`discard-live` -> `promote` -> `stamp` -> `cleanup`). A failure before `promote` has finished rolls back. From then on the previous take is live and `state.json` is stamped from it, so a rejected chapter keeps its details and the next boot does not take it for a legacy reject. A failed stamp is parked, cleanup of the discards still runs, and the journal stays at `stamp`.
26. **A lone previous take is promoted by `reconcileSlug`'s step 6 (R3-5)**, which replaces fsck case 1. Orphan live sidecars are quarantined first. An excluded chapter's previous take is quarantined instead, and a slug `state.json` does not list keeps it. The promotion drops the chapter's pending A/B entry after the stamp (`dropEntry`, R6-8), except an entry with no stamps at all, which pairs nothing and stays for Accept to record ([owner decision 2 of 2026-12-05](https://github.com/dudarenok-maker/Castwright/issues/4321)); a failed drop keeps the journal, so the next replay drops it. Reject's own restore keeps the entry. `reconcileSlug` answers `{ promoted, restored }`: `restored` is also true when its replay rolled a restore journal forward, so a retried Reject or restore-unrecorded whose first stamp parked answers success instead of `no_previous_audio` and records `rejected` for an entry with no stamps.
27. **Accept is a journalled `acceptTake`** (`discard-prev` -> `installed` -> the `accepted` record -> `cleanup`). Accept and Reject choose their row from the live segments' `takeId`, never from `state.json`'s `audioTakeId` mirror (E6). An entry whose A take is already live records `rejected`; any other live take moves and records nothing. The `live_audio_missing` pre-check is gone (R4-3).
28. **Review entries carry `takeId`, `previousTakeId` and `previousRenderedAt`**, and an entry matches a chapter whose `audioRenderedAt` is either `renderedAt` or `previousRenderedAt`.
29. **Entries with no `takeId` are matched by time** ([owner decision 2026-12-04](https://github.com/dudarenok-maker/Castwright/issues/4321#issuecomment-7402374627), option (a)). Such an entry is the B row when the live segments' `synthesizedAt` equals its `renderedAt`; for the A row it uses `previousRenderedAt` when present. An entry with no stamps at all is the B row, as before. So an unstamped entry whose B take was lost and A promoted over (R3-5) is accepted with nothing to discard. There is no backfill.
30. **A restore or promotion journal at `stamp` or later is supersedable** (E12 widened), and a superseded promotion hands its owed entry drop to the commit. Commit step 4's only-copy rule stays ([owner decision 1 of 2026-12-05](https://github.com/dudarenok-maker/Castwright/issues/4321)): with no live audio a previous take is the chapter's only audio and is never discarded, so a superseded journal that stops step 0's promotion leaves the new take beside it. Step 0's promotion is the normal path, and the rule is the corner it cannot reach. A partial writer whose base audio is gone answers `changed` whatever segments are left: segments do not make a take live.
31. **There is no `revision-op` lock.** Accept, Reject and restore-unrecorded hold `book-op` for their whole span; the order is `book-op` -> `book` -> `state-json` and `book-op` -> `revisions`, never nested.
32. **A score pass reads each chapter's segments once**, and skips a chapter whose embeddings and segments carry different take ids.
33. **`commitScoring` is the one writer of verdict rows and attempted markers.** Ids are minted in a pre-read span; each write is a short `book-op` span that lands only while the chapter's live segments still carry the scored id. A slug a take journal names is skipped.
34. **A mid-pass take mismatch queues one re-run** of the mismatched chapters at the pass's own run key. That re-run asks for no further one unless a new trigger merged into it, and first-phase skips and journal skips never re-arm. A chapter that mismatched is also dropped from the rest of that pass: `scoreBook` removes its slug from the pass's `chapterData` as soon as any commit span (the attempted-marker span included) refuses it, so later commits neither score nor write it, and the guard line `[take] <slug>: the take changed while it was being scored; nothing written` is logged once per slug per pass, while `casMismatchedSlugs` still reports it for the one queued re-run (#5667). The drop also removes the chapter from Phase 2, because the prune runs before it: the chapter's lines leave the anchor pool, voice info and current-voice facts for the rest of the pass, while the roster still names the characters whose lines were there, so a character whose anchors sat only in that chapter takes the too-thin path (an audition render, or the no-current-voice marker when its cast row names a current voice) instead of an in-book centroid until the queued re-run restores the result. On that path the pass can do more work, not less. Pinned by `logs and refuses a mismatched chapter once across several characters` and `omits a slug from later commits once its take changed between commits` and `logs once when the attempted-marker span is the one that refused the chapter` in `aggregate.test.ts`; the Phase-2 consequence by `an untouched book builds the in-book centroid from the chapter that is later refused` and `a character whose anchors sat only in the refused chapter auditions instead of using an in-book centroid`.

## Invariants to preserve (Phase 4: exclude, restructure, export fence)

35. **Exclude is a journalled `dropAllTakes`** (OD6). `POST .../chapters/:chapterId/exclude` with `excluded: true` drops the previous take, every live part including orphan sidecars, the take fields and the pending review entry through a `drop` journal; only a copy that is the chapter's sole audio is quarantined to `audio/.orphaned/`. Errors answer 409 `take_repair_pending` or the curated 500, and a throw after the state write still updates the live ManuscriptRecord. Pinned by `workspace/chapter-take.drop.test.ts`, `workspace/chapter-take.drop-replay.test.ts` and `routes/book-state.test.ts`.
36. **A bundle overwrite supersedes a carried drop journal** (E14). A drop is supersedable only past `discard`, and `replaceTake` absorbs one without replaying it, so the swap decides `excluded`. Pinned by `import/scan-import-folder.take-replace.test.ts` and `workspace/chapter-take.step0.test.ts`.
37. **The render's chapter start re-checks `excluded` after replay** (E17) and skips the chapter without touching its queue entry. Pinned by `routes/generation.chapter-start.test.ts`.
38. **Reject and `restore-unrecorded` answer `book_busy` while an export runs** (OD7); Accept is unchanged. Pinned by `routes/revision-ops.test.ts`, `routes/chapter-audio.test.ts` and `workspace/busy-sentence.test.ts`.
39. **A restructure's audio moves through a `relabel` book journal** with a cursor (`planned` -> `state-landed` -> ...). Its type, schema and readers, its `stage`, `drop` and `clear-stale-previous` groups, and its land, metadata and cleanup steps are idempotent by cursor. `reconcileBook` replays it: before `state.json` carries `relabelJid` it rolls back and restores `manuscript-hints.json`, after that it only runs forward. Pinned by `workspace/chapter-take.journal.test.ts`, `workspace/chapter-take.relabel-groups.test.ts`, `workspace/chapter-take.relabel-replay.test.ts` and `workspace/take-fields.test.ts`.
40. **A restructure settles the plan's slugs before it plans**, and its presence test is an OR of `audioRenderedAt` and a take on disk. Pinned by `routes/chapters-restructure.test.ts` and `workspace/restructure.test.ts`.
41. **The restructure journals the relabel before the hints write, stamps `relabelJid` in the state write, and rolls back when that write fails.** Pinned by `routes/chapters-restructure.relabel.test.ts`.
42. **After state lands, a restructure parks its failures, runs the remaining writes and rethrows the last.** A move failure answers one fixed 500 sentence and schedules background `reconcileBook` retries at 1, 2, 4 s then every 5 s, none past 60 s; a parked edits write skips the cache rebuild. Pinned by `routes/chapters-restructure.park.test.ts`.
43. **Pending review entries follow the relabel plan.** A source with a previous take moves its entry to the new chapter; chapters at the plan's `drop` and `clearStalePrevious` slugs drop theirs. `rewrite-chapter-slugs.ts` is gone, and the guard allowlist no longer lists it. Pinned by `routes/chapters-restructure.pending.test.ts` and `workspace/chapter-take.guard.test.ts`.

## Test plan

### Automated coverage

All paths are under `server/src/` unless they say otherwise, and each exists in the tree at this commit.

| # | Invariant | Test file |
|---|-----------|-----------|
| 1 | one module, the suffix table, the probes | `workspace/take-fields.test.ts`, `workspace/take-fields.finder.test.ts`, `workspace/chapter-take.test.ts` |
| 1 | the guard allowlist, with exact counts | `workspace/chapter-take.guard.test.ts`, `test-utils/guard-scan.test.ts` |
| 2 | lazy `takeId` at boot check and at Accept/Reject | `workspace/chapter-take.migration.test.ts`, `routes/revision-ops.test.ts` |
| 3 | preserve, restore, accept with the real extension | `workspace/chapter-take-previous.test.ts`, `routes/chapter-audio.test.ts` |
| 3 | finalize, rewrite and fsck use the real name | `audio/finalize-chapter-write.test.ts`, `workspace/chapter-take.relabel-groups.test.ts`, `workspace/fsck-orphan-audio.test.ts`, `workspace/restructure.test.ts` |
| 3 | the A-side routes and mime types | `routes/chapter-audio.test.ts`, `workspace/revisions-store.test.ts` |
| 4 | multi-live and wrong-name resolution, `.orphaned/` | `workspace/chapter-take.reconcile.test.ts`, `routes/book-state.reparse.test.ts` |
| 5 | the legacy-reject re-stamp | `workspace/chapter-take.migration.test.ts` |
| 6 | `TAKE_STATE_FIELDS` as the one list | `routes/book-state.server-owned-chapter-fields.test.ts`, `workspace/chapter-uuid.test.ts`, `workspace/scan.heal-take-fields.test.ts`, `routes/analysis.title-flags.test.ts` |
| 7 | `slug_bound` refusals | `routes/book-state.slug-bound.test.ts` |
| 9 | completed slugs and chapters use the live-take predicate | `routes/book-state.completed-slugs.test.ts`, `workspace/scan.test.ts` |
| - | readers: exports, portable book, QA aggregation | `export/build-portable-book.test.ts`, `audio/render-integrity/aggregate.test.ts`, `audio/render-integrity/verdicts-io.test.ts` |
| - | the M4A A/B player in a real browser | `e2e/revision-diff-m4a.spec.ts` |
| - | the client mock serves the previous take | `src/lib/api.mock-revisions.test.ts` |
| 10 | staging | `workspace/chapter-take.prepare.test.ts` |
| 10, 11, 14 | the journal file layer and the commit | `workspace/chapter-take.journal.test.ts`, `workspace/chapter-take.commit.test.ts` |
| 11, 15 | per-part replay decisions, replay, commit step 0 | `workspace/chapter-take.replay-decide.test.ts`, `workspace/chapter-take.replay.test.ts`, `workspace/chapter-take.step0.test.ts` |
| 12, 13 | the render's commit span, retries and chapter start | `routes/generation.commit-span.test.ts`, `routes/generation.commit-retry.test.ts`, `routes/generation.chapter-start.test.ts` |
| 12, 13, 14 | splice and QA repair | `routes/chapter-splice.take-commit.test.ts`, `routes/chapter-qa-repair.take-commit.test.ts` |
| 16 | backup restore and the bundle overwrite | `routes/backup.restore-takes.test.ts`, `import/scan-import-folder.take-replace.test.ts` |
| 16 | the state PUT's replay | `routes/book-state.slug-bound.test.ts` |
| 20 | the listening autosaves | `routes/book-state.test.ts` |
| 17 | the sweep | `workspace/chapter-take.sweep.test.ts`, `workspace/fsck-orphan-audio.test.ts` |
| 18 | the heal's skip | `workspace/scan.heal-journal-skip.test.ts` |
| 19 | score triggers | `routes/generation.scoring-triggers.test.ts` |
| 20 | `withBookOpRetry` | `workspace/book-op-retry.test.ts` |
| 15, 24 | route answers | `routes/take-entry-refusal.routes.test.ts`, `routes/exports-portable.take-refusal.test.ts` |
| 21 | registration order and the base carry-forward | `routes/chapter-splice.base-read.test.ts` |
| 23 | the fsck's journal handling | `workspace/fsck-orphan-audio.journals.test.ts` |
| 25 | the restore and accept journals' file layer and replay | `workspace/chapter-take.journal.test.ts`, `workspace/chapter-take.replay-restore-accept.test.ts` |
| 25 | `restoreTake`, `rejectTake` and the two routes | `workspace/chapter-take.restore.test.ts`, `routes/revision-ops.test.ts`, `routes/chapter-audio.test.ts` |
| 26 | the promotion and its `dropEntry` | `workspace/chapter-take.promotion.test.ts`, `workspace/fsck-orphan-audio.test.ts` |
| 27, 29 | `acceptTake`, the live-token table and entries with no `takeId` | `workspace/chapter-take.accept.test.ts`, `routes/revision-ops.test.ts` |
| 28 | entry fields and the widened chapter match | `workspace/revisions-store.test.ts` |
| 30 | superseding stuck restore journals | `workspace/chapter-take.step0.test.ts`, `workspace/chapter-take.commit.test.ts` |
| 31 | `book-op` in place of `revision-op` | `routes/book-op.single-book-routes.test.ts`, `routes/revision-ops.test.ts`, `routes/chapter-audio.test.ts` |
| 32 | one segments read and the take-id check | `audio/render-integrity/aggregate.test.ts`, `audio/segments-io.test.ts` |
| 33 | `commitScoring` and the pre-read span | `workspace/chapter-take.scoring.test.ts`, `audio/render-integrity/aggregate.test.ts`, `routes/generation.scoring.test.ts` |
| 34 | the re-run and its bound | `routes/generation.scoring.test.ts`, `audio/render-integrity/aggregate.test.ts` |
| 35 | `dropAllTakes` and its replay | `workspace/chapter-take.drop.test.ts`, `workspace/chapter-take.drop-replay.test.ts`, `routes/book-state.test.ts` |
| 36 | the bundle overwrite supersedes a drop | `import/scan-import-folder.take-replace.test.ts`, `workspace/chapter-take.step0.test.ts` |
| 37 | the chapter-start skip | `routes/generation.chapter-start.test.ts` |
| 38 | the export fence | `routes/revision-ops.test.ts`, `routes/chapter-audio.test.ts`, `workspace/busy-sentence.test.ts` |
| 39 | the relabel journal, its groups and its replay | `workspace/chapter-take.journal.test.ts`, `workspace/chapter-take.relabel-groups.test.ts`, `workspace/chapter-take.relabel-replay.test.ts`, `workspace/take-fields.test.ts` |
| 40 | settle before plan, presence as an OR | `routes/chapters-restructure.test.ts`, `workspace/restructure.test.ts` |
| 41 | journal before hints, rollback | `routes/chapters-restructure.relabel.test.ts` |
| 42 | park, one sentence, background retries | `routes/chapters-restructure.park.test.ts` |
| 43 | pending entries from the plan, the retired rewrite | `routes/chapters-restructure.pending.test.ts`, `workspace/chapter-take.guard.test.ts`, `audio/qa-report.test.ts`, `routes/book-state.reparse-lock.test.ts` |

### Manual walkthrough (m4a book)

Use `server/src/__fixtures__/the-coalfall-commission.md`, the canonical manuscript, in a book set to the AAC/M4A format.

1. Render chapter 1. List `audio/`. Expected: `01-<slug>.m4a` plus its sidecars, and no `.previous.*` file.
2. Re-render chapter 1 with review on. List `audio/` again. Expected: the new `01-<slug>.m4a`, and `01-<slug>.previous.m4a` with its `.previous.*` sidecars. No `.previous.mp3`.
3. Open the A/B player. Expected: both takes play.
4. Reject the new take. List `audio/` once more. Expected: `01-<slug>.m4a` is the original take, with no stray `.previous.mp3`, and nothing under `audio/.orphaned/`.

Since Phase 3, Reject moves the rejected take aside under a journal before it restores, and `state.json` is stamped from the restored take.

### Manual walkthrough (Phase 2, Windows)

Same book as above. `$f` is the full path of the chapter's live audio file.

5. Re-render chapter 1 and let it finish. List `audio/`. Expected: the new live take and its `.previous.*` take, and no `.take-journal.*`, `.next-*` or `.discard-*` file.
6. In PowerShell, hold the live file so it can be read but not renamed: `$h = [IO.File]::Open($f, 'Open', 'Read', 'Read')`. Re-render the chapter, and run `$h.Close()` after synthesis and assembly are done, while the chapter is still in progress. Expected: the chapter waits and then completes; it never shows a failure, and the old take is untouched while the file is held.
7. Restart the server with a short `CHAPTER_NO_PROGRESS_MS` that is still longer than any one synthesis step, repeat step 6 and keep the file held. Expected: the chapter fails with "the chapter's audio file is in use (an export or clip may be running); the render was not saved"; the old take still plays, and no `.next-*` file is left.
8. Run a splice (Fix audio) on the chapter, and start a render of the same chapter while it runs. Expected: the splice ends as displaced, and the render installs its take.
9. Copy a `<slug>.previous.segments.json` into `audio/` for a chapter with no previous audio, then restart the server. Expected: the file is under `audio/.orphaned/`.
10. Import a portable bundle of the book over itself while chapter 1 has a pending A/B review. Expected: the chapter plays the bundle's take, no `.previous.*` take is left for it, and its pending review is gone.

**On-box timings.** Per the owner's 2026-11-26 comment on #4320, the real commit-span timings and waiter outcomes are owed by Phase 4's register rows (#4324 step 3), not by Phase 2. Phase 2 adds no register row; Phase 4 records them in row A142 (Row Q).

### Phase 3 on-box acceptance

This PR adds one on-box register row for Phase 3 (row A140, [owner decision 2026-12-04, point 2](https://github.com/dudarenok-maker/Castwright/issues/4321#issuecomment-7402791323)). It supersedes the spec's placement of that row in Phase 4. Phase 4 (#4324) keeps Row Q's timings and its own rows.

On the GPU box, with a real sidecar and a real M4A book:

1. Render a chapter, splice a sentence, and Reject. Expected: the original take comes back and plays, and the chapter is not re-decoded at the next boot.
2. Render again and Accept. Expected: the new take stays and the previous take is gone.
3. Run a scoring pass over the book. Expected: it completes with its per-character commits.

### Phase 4 on-box acceptance

This PR adds one on-box register row for Phase 4 (row A142). The spec's m4a bullet stays in row A140 ([owner decision on #4321, 2026-12-04](https://github.com/dudarenok-maker/Castwright/issues/4321#issuecomment-7402791323)). On the GPU box, with a real sidecar and a real rendered book on NTFS:

1. Time every commit span (render, splice, Accept and Reject) as the life of its take journal. Expected: each is well under the waiters' 30 s retry bound. A scoring pass writes no take journal (its writes are atomic tmp-and-rename files), so it has no span to time. Scoring only scores chapters rendered with speaker QA on, and a pass that needs audition centroids can run for many minutes (18+ min on the 16 GB card on 2026-12-11) while exclude answers 409 `book_busy`.
2. While an MP3-zip export holds a chapter's live file, and while a slow commit runs, keep the player open and start a render of another chapter. Expected: each waiter waits and succeeds, or the answer is recorded with its log lines.
3. Exclude a chapter with a live take, a previous take and a pending entry, then a chapter whose only audio is a previous take. Expected: nothing is left at the slug and no `.discard-*` or `.take-journal.*` file remains; the lone previous take is under `audio\.orphaned\`.
4. Reorder two rendered chapters, merge two, then merge one whose audio another program holds for reading but not for moving: `$f = [IO.File]::Open('<path>', 'Open', 'Read', 'Read')` (`FileShare.Read`). Expected: each take is at its new slug and plays; the held one shows the "could not be moved into place" sentence and lands within 60 s of the file being closed. A file locked against reads (`FileShare.None`) is a different outcome, and it is intended: the pre-move settle cannot read it, so the merge fails whole before anything moves, answering "Files could not be read or written right now. Try again.", with every take file still at its slug and no restructure journal written (owner decision on #5621, 2026-12-12).
5. Press Reject on a pending take while an export runs. Expected: the app refuses with the busy message and `audio\` is unchanged.

## Still owed by later phases

Nothing. Phase 4 ([#4324](https://github.com/dudarenok-maker/Castwright/issues/4324)) shipped every remaining fence; its on-box row is A142.

**On-box acceptance is not owed by Phase 1 or Phase 2,** so neither adds a register row; Phase 3 adds A140 and Phase 4 adds A142 (above). Spec §7 Phase 4 step 3 places Row Q in Phase 4. §8.4 made row Q's OneDrive cells a gate for Phase 2; they were recorded on 2026-11-26 (PR #4724).

## Out of scope

The on-box register's live-view publication, which the supervise child does after merge. `docs/BACKLOG.md` is untouched, since these are `bug` issues rather than `type:feature`.

## Ship notes

(Filled in when status flips to `stable`.)
