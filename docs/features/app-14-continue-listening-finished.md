---
status: active
shipped: null
owner: null
---

# Companion: finished book leaves Continue listening shelf (app-14)

> Status: active
> Key files: `apps/android/lib/src/data/library_database.dart`, `apps/android/lib/src/data/drift_local_library.dart`, `apps/android/lib/src/domain/home_shelf.dart`, `apps/android/lib/src/data/player_controller.dart`, `apps/android/lib/src/data/companion_runtime.dart`, `apps/android/lib/src/ui/library_home_screen.dart`
> URL surface: indirect — Android companion home screen shelf rail
> OpenAPI ops: none (Branch 1 is all on-device; cross-device sync is deferred to Branch 2)

Related plans: [188 — Android companion app](188-android-companion-app.md) (umbrella), [app-4 finished tracking](188-android-companion-app.md).

## Benefit / Rationale

- **User:** A book you finish listening to stops cluttering the "Continue listening" shelf automatically — and every chapter gets its tick mark — without any manual action. You can still replay a finished book; it re-appears on the shelf and the ticks clear when you resume it.
- **Technical:** A single `Books.hidden` flag (Drift schema 6) drives shelf exclusion. The player emits an early near-end event — rather than waiting for the audio engine's own `completionStream` — so skip/seek into a chapter's final 10 seconds reliably ticks the chapter even if the engine never fires its end event.
- **Architectural:** Keeps all state local (on-device Drift DB) in Branch 1. The `bookCompletedStream` is a new extension point for Branch 2's cross-device sync (calling `POST /api/books/{id}/shelf-status` when the book finishes). The long-press remove uses the same `setBookHidden` seam.

## Architectural impact

**New seams / extension points:**

- `Books.hidden` column (Drift schema 6, `BoolColumn`, default `false`) — the gate that `buildContinueListening` filters on.
- `DriftLocalLibrary.setBookHidden(bookId, bool)` — direct hidden flag setter; used by the long-press remove path and Branch 2's server-push path.
- `DriftLocalLibrary.markBookFinished(bookId)` — sets every chapter's `finished = true` AND `hidden = true` AND the book's own `finished = true` (so a book with no chapter rows reads as finished before the next pull); called by `companion_runtime` on book-completion.
- `PlayerController.bookCompletedStream` — a `Stream<String>` emitting the `bookId` once when playback enters the last `kFinishThreshold` of the last chapter. Branch 2 can subscribe to this alongside the runtime to push to the server.
- `const Duration kFinishThreshold = Duration(seconds: 10)` (top-level in `player_controller.dart`) — the single named constant controlling the "fire early" window. Fires when `remaining <= kFinishThreshold`, covering the 5–10 s zone.

**Invariants preserved:**

- Existing `chapterCompletedStream` / `markPlayed` / resume-sync behavior is unchanged. `markPlayed` now additionally clears `hidden` (reversibility) but its chapter-finishing semantic is the same.
- Chapters ≤ 10 s in duration fall back to the engine's `completionStream` for their per-chapter tick (near-end math can't fire before the audio starts for very short chapters).
- `buildContinueListening` ordering (newest `lastPlayedAt` first) is preserved; `hidden` books are excluded before the sort.

**Migration story:**

- Drift schema 5 → 6: addColumn migration (`await m.addColumn(books, books.hidden)`). No data loss; existing rows default to `hidden = false`.

**Reversibility:**

- `markPlayed(bookId, isoNow)` clears `hidden = false`. So replaying a finished/hidden book restores it to the shelf immediately on the next resume.
- The `Books.hidden` column can be dropped in a future schema revision with no API surface change.

## Invariants to preserve

- `kFinishThreshold` in `player_controller.dart` (top-level constant) is `Duration(seconds: 10)` — the finish fires when remaining audio is at or below 10 s.
- `_nearEndTickedUuid` de-dup in `PlayerController._onTick` ensures a single chapter emits at most one `chapterCompleted` event via the near-end path per chapter open.
- `_bookFinishEmitted` de-dup in `PlayerController._onTick` ensures a single book emits at most one `bookCompleted` event per `openBook` call; the flag is reset in `openBook` / `_loadIndex` so replay re-fires.
- `Books.hidden` in `library_database.dart` (schema 6) is `BoolColumn` with `withDefault(Constant(false))`.
- `DriftLocalLibrary.markPlayed` sets `hidden = false` — replay always un-hides.
- `buildContinueListening` in `home_shelf.dart` filters `b.inProgress && !b.hidden` before sorting.

## Test plan

### Automated coverage

- `apps/android/test/data/drift_local_library_test.dart`:
  - `setBookHidden persists and surfaces via listBooks` — round-trips `hidden = true/false`.
  - `markBookFinished ticks all chapters and hides the book` — all chapters `finished`, `BookSummary.hidden = true`.
  - `markPlayed clears hidden flag` — after `markBookFinished`, calling `markPlayed` sets `hidden = false`.
- `apps/android/test/domain/home_shelf_test.dart`:
  - `buildContinueListening excludes hidden books` — a hidden in-progress book does not appear on the shelf.
  - `buildContinueListening still orders visible books newest-first` — ordering invariant preserved.
- `apps/android/test/data/player_controller_test.dart`:
  - `near-end position ticks the chapter without waiting for completion` — position tick at 51 s of a 60 s chapter emits `chapterCompleted`; a second tick for the same chapter does not re-emit.
  - `last chapter near-end emits bookCompleted once` — position tick in the last 10 s of the last chapter emits `bookCompletedStream` once; a second tick does not re-emit.
  - `non-last chapter near-end does NOT emit bookCompleted` — a near-end tick on a non-last chapter does not emit `bookCompletedStream`.
- `apps/android/test/ui/library_home_screen_test.dart`:
  - `long-press shelf card shows remove-from-shelf sheet` — long-pressing a shelf card opens the bottom sheet.
  - `tapping Remove from Continue listening hides the book` — tapping the remove tile calls `setBookHidden(true)` and the card is gone from the shelf.

Surfaces not yet unit-tested: `companion_runtime` wiring of `bookCompletedStream → markBookFinished` is device glue (no unit harness — consistent with the rest of `companion_runtime`); covered by the above tests + the manual walkthrough below.

### Manual acceptance walkthrough

Run on a real device or emulator connected to the local Castwright server with at least one downloaded book that has two or more chapters.

1. **Finish the last chapter.**
   Play a book to the last chapter. With ≤ 10 s remaining (or use the seek bar to jump to the last 10 s), confirm:
   - The book card disappears from the "Continue listening" shelf on the home screen.
   - Every chapter row in the library / book detail shows a tick mark.

2. **Skip/seek into a chapter's last 10 s.**
   On any chapter (not necessarily the last), seek to within the final 10 s without finishing the chapter. Confirm:
   - A tick mark appears for that chapter.
   - The shelf is unaffected (book stays on shelf unless this was also the last chapter in step 1).

3. **Long-press → Remove.**
   Long-press any card on the "Continue listening" shelf. A bottom sheet appears with "Remove from Continue listening". Tap it.
   - The card disappears immediately from the shelf.

4. **Replay a removed / finished book.**
   Open any book that was removed/finished (it still appears in the full library). Resume or start playback.
   - The book reappears on the "Continue listening" shelf.
   - The chapter ticks of a truly finished book (the synced `finished` flag, or every chapter ticked) clear as soon as the book is selected in the library (loaded or not), started from Android Auto, tapped in the chapter list of an already-open player (while the player holds that book), seeked to a point before its finish window, or when a backward-navigation replay is detected (a pane that merely mounts, such as on rotating or unfolding, releases nothing); a book you only removed from Continue listening (long-press) is not finished and keeps its ticks. `clearBookFinished` clears every chapter's `finished` flag, and a re-downloaded chapter loses its tick too.

## Behavior notes

### Auto-delete-finished interaction (C1)

When a book is finished, `markBookFinished` ticks **every** chapter as finished — including chapters the user may have skipped. This is intentional: a completed book should show full tick marks regardless of whether every chapter was listened to in full.

The companion app has an off-by-default **"Auto-delete finished chapters"** setting (key `auto-delete-finished`, defaulting to `false` in `app_settings.dart`; toggled in `app_settings_screen.dart`, 'Sync & downloads'). If the user has enabled this setting, finishing a book makes the entire book's downloaded audio — including chapters they skipped — eligible for deletion on the next enforcement pass: when the companion starts (`LibraryHomeScreen.initState`), at the end of each auto-sync pass (`autoSyncPass`), or after a download (`LibraryHomeScreen._download`), all through `CompanionRuntime.enforceStorageCap` and `DriftLocalLibrary.applyEviction`. A pass never touches the book the player currently holds (`planStorageEviction`'s `heldBookIds`; owner decision 2026-12-11, #5535), so it never deletes audio under the player; it takes that book on the first pass after the player moves to another book or at the next launch (a relaunch builds a fresh player that holds no book). Paired tests: `apps/android/test/data/auto_sync_pass_test.dart`, `apps/android/test/ui/library_home_launch_enforce_test.dart`.

A book you come back to is no longer a finished book, where finished means the synced `finished` flag or every chapter ticked, never the `hidden` flag a manual remove from Continue listening also sets (owner decision 2026-12-06). Every user selection in the library releases a finished book (`LibraryHomeScreen._onSelect` calls `releaseBookIfFinished` before it updates the active book, in both layouts, whether or not the player already holds that book, which is how a finished one-chapter book is released on re-select; the open pane re-reads its ticks off `DriftLocalLibrary.bookReleased`), and so does a finish that was never pulled from the server. Android Auto's `play`, a chapter tap in an open player (`PlayerPane._playChapter`, whether or not the player holds that pane's book, released before any activation) release it too, as a one-chapter book emits no backward replay signal. `runActivateBook` and `PlayerPane` mounting never release, since a rotation, fold or unfold across the 840 dp breakpoint mounts a pane with no user action, even while Android Auto's book is the one the player holds. Such a pane does not activate its book at all (#5393, owner decision 2026-12-06): it shows the active book's chapters, the player keeps what it holds, and `markPlayed` does not run, so a finished book stays off Continue listening. A tap on that book's tile or on one of its chapters then activates it and releases it, as any user tap does, so Auto-delete never removes the audio being played (and no enforcement pass touches the book the player holds, `planStorageEviction`'s `heldBookIds`). The pane's transport activates it too (`PlayerPane._activateShownBook`): play (`_togglePlay`), a slider or waveform seek (`_seekFraction`) and skip (`_skip`). A play press releases a finished book only from before its finish window (`PlayerController.play()` applies the same window rule as `_userSeek`, so the pane, a lock-screen or headset play through `CompanionAudioHandler.play()` and a car's transport play all follow it), so pressing play inside the window leaves it finished; a chapter tap releases it whatever the position. In a crossed pane the slider, waveform, position and duration show the shown book's saved resume point on its resume chapter's timeline (`PlayerPane._shownPoint`, `_shownChapter`; `--:--` with no seek when that chapter has no known duration), never the car's book's (owner ruling 2026-12-08), so a scrub there lands near the resume point and does not release a finished book from it. The point is re-read when a pull writes the shown book's row while crossed (`DriftLocalLibrary.playbackSaved`), and a scrub update that arrives before its activation finishes is dropped when the pull has loaded another chapter than the one drawn, so the book stays at its real place (a drag that continues past the activation is a known gap, tracked in #5468); the play button shows the shown book's state (play while the player holds another book). Seeking in it to a point before its finish window (`PlayerController._userSeek`, the one entry point for the slider/waveform, skip buttons and lock-screen or car seeks: it emits the replay signal and resets the near-end guards so the book can finish again; the window is the last chapter's final `kFinishThreshold` (10 s) widened by one skip-back, so skipping back once from where the book finished does not release it), replaying it by backward chapter navigation (`clearBookFinished`) and re-downloading a chapter (`recordChapterMeta` on an existing row) all clear the chapters' `finished` flags, so Auto-delete only removes audio you have finished since. A book you have just downloaded is also protected from the auto-delete pass that follows its download. The flags clear per chapter fetched: Download on a book whose audio was all auto-deleted fetches every chapter, so the whole book keeps its audio through the next launch, auto-sync pass or download of another book (paired test: `apps/android/test/data/replay_auto_delete_test.dart`). "Update (re-sync)" fetches only the chapters whose fingerprint changed, so a finished book whose audio is still on the device keeps `finished = true` on its untouched chapters; the just-downloaded protection covers them only for that one pass, and the next launch, auto-sync pass or download of another book can auto-delete them unless you open the book first. The book itself stays in the library and remains re-downloadable at any time; once all of its audio has been auto-deleted it shows as not downloaded, so Download is offered again. Replaying a finished book (calling `openBook` again) clears the `hidden` flag via `markPlayed` and restores it to the "Continue listening" shelf. The user can then download and listen again normally.

**Summary:** enabling "Auto-delete finished chapters" means finishing any book — even one where chapters were skipped — may free disk space for all of that book's audio on the next enforcement pass.

## Out of scope

Cross-device sync is deferred to Branch 2 (not in this plan):

- Calling `POST /api/books/{id}/shelf-status` on auto-finish or manual remove so the web shelf reflects the phone's state.
- Pulling server `finished`/`hidden` state into Drift on sync so finished state survives a reinstall and a book finished on the web leaves the phone shelf.
- Fixing the `listenedAt` reconcile in `resume_reconcile.dart` to compare parsed `DateTime` instants rather than raw ISO strings (timezone/format skew silently drops a push). See `apps/android/lib/src/domain/resume_reconcile.dart`.

## Suggested follow-ups (Branch 2)

- **Cross-device shelf sync:** On `bookCompletedStream` (and on `setBookHidden(true)` from the long-press), call `POST /api/books/{id}/shelf-status` with `{ finished: true, hidden: true }` so the web app's Listen shelf updates immediately.
- **Server → companion pull:** During delta sync, pull `finished`/`hidden` from the server's `listen-progress.json` (plan 213 `POST /shelf-status` payload) into Drift so reinstalled companions inherit the correct shelf state and a book finished on the web leaves the phone shelf.
- **`listenedAt` reconcile fix:** `resume_reconcile.dart` compares `listenedAt` as raw ISO strings; timezone or sub-second formatting differences can silently drop a valid push. Fix to parse + compare as `DateTime` and add a paired regression test with a timezone-skewed pair.

## Ship notes

(Filled in when status flips to `stable`.)
