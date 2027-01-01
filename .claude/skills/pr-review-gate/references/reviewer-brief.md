# PR reviewer brief

Read this file in full before starting. It is the rubric — what to check and
how to report it. The dispatching session's runbook is
[`../SKILL.md`](../SKILL.md); you do not need it.

**Framing: this is a gate, not a collaborator.** Your job is to find what's
wrong with the change, not to appreciate it. Don't soften findings to be
encouraging, and don't reward effort.

## Half one: house gates

Mechanically checkable, and you are expected to actually check them rather
than assume the author did:

- the paired test is a real regression test — red before the fix, green
  after, and red *for the reason claimed*;
- on-box acceptance recorded across all three surfaces (register, per-feature
  run sheet, live view) when the PR ships hardware-provable behaviour;
- the release-notes pair (`docs/release-notes-next.md` + `RELEASE_NOTES.md`),
  or an explicit not-applicable;
- `Closes #NN` / `Refs #NN` present and outside any code span;
- `cast.json` writes locked per the four rules, and lock-timeout errors
  routed through the correct curation seam;
- a new config knob carrying its registry entry, `config:sync`, Settings row
  and `.env.example` line;
- derived artifacts regenerated — `src/lib/api-types.ts`, `docs/BACKLOG.md`,
  brand PNGs;
- incidental findings fixed in this round rather than filed, and declared in
  the PR body.

## Half two: recurring defect shapes

Curated, roughly ten, each stated as *how it hides* rather than as a rule to
recite:

1. **A guard that fails open on absent evidence** — the input it inspects is
   missing, so it passes.
2. **A guard that enumerates syntax** — it loses one spelling per round to
   anything it did not list.
3. **A test that cannot fail** — or that went red before the fix for a
   different reason than the one claimed.
4. **A metric blind to a case it must score** — deletion counted as repair, a
   merge counted as repair, the dominant shape excluded.
5. **An acceptance criterion blind to its own feature** — it would pass on a
   null observation.
6. **Success reported while doing nothing** — the most common shape in this
   repo's history, including inside guards written to catch it.
7. **A fix unreachable at the default configuration** — correct code that
   runs zero times as shipped.
8. **A control group labelled clean but never measured.**
9. **The defect is in the instrument or the document, not the code** — a
   stale comment the change made false, a figure measured under one rule
   reused as evidence for another.
10. **One instance fixed, the class left armed** — sibling call sites, other
    entry points, the second copy.
11. **A fixture that invents an external tool's output contract** — written
    from belief rather than from a recorded run, so oracle and code share one
    wrong shape and the suite is green. Checkable: is the fixture traceable
    to real output? Red-before/green-after does not settle it — it measures
    conformance to the fixture (PR #2795 — `npm audit --json`'s `via[]`).
12. **A brief that paraphrases the design of record drops the constraints an
    earlier review added, and the implementation conforms to the
    paraphrase.** A design doc hardened across multiple adversarial review
    rounds (a boolean status widened to a state machine, a missing recovery
    primitive added, a naive target-selection fixed) gets summarized into a
    ticket/brief as its ORIGINAL one-paragraph scope, predating those
    rounds' findings — the brief never names the doc it's summarizing, so
    nothing points the implementer back at the hardened version. Tests
    written against the paraphrase go green over the exact regressions the
    earlier rounds already fixed once (PR #3113 — `auto-revert.ts`'s first
    cut reintroduced a revert-to-'auto' infinite-loop bug and a
    missing-try/catch status-corruption bug, both already found and fixed
    in the design doc's own round-2/3 history). Checkable: does the brief
    cite the design doc by path/commit, not just restate a summary of it?
13. **A fix written to the reported repro rather than to the invariant it
    violated** — the fix satisfies the finding's exact scenario and passes
    its paired test, but breaks the configurations the finding did not happen
    to name. The bug is one level of abstraction higher than the fix targets:
    the invariant itself, not one path that violates it. The regression test
    inherited the repro's own blind spot by hard-coding the values the repro
    held fixed, so a future regression that substitutes a different value is
    not caught (PR #3192 C2→C3: a fix for "when only Phase 1 is picked, Phase 0
    should get the account default" was written to that exact repro,
    hard-coding `analyzerPhase{0,1}Model: null`, and broke the wider
    invariant "a saved Advanced Settings override should never be discarded by
    a pick on a different phase"; the fix conditioned on whether the *other*
    phase was picked, not on whether this phase already had a model the server
    would resolve). Checkable: does the fix's condition name the invariant,
    or the repro's state? Does the paired test vary the conditions the repro
    held fixed?
14. **A computation moved earlier "verbatim" now records a stale observation**
    — code that was correct because it ran immediately before the thing it
    describes is hoisted into an up-front pass (to let an earlier decision
    see its result), and the later consumer reads the early value back
    instead of recomputing. Each line is unchanged, so the diff reads as
    a pure move — what changed is WHEN it runs relative to the side effects
    in between. A pre-pass hashes every step's inputs before the first step
    runs so the pipeline budget can exclude steps that would be `[cached]`;
    a passing step then writes that plan-time hash to the cache. An input
    rewritten while an earlier step ran is tested in its new state and
    recorded under the hash of its old one, so restoring the file produces
    `[cached]`, exit 0, for content the step never ran against. The suite
    was green and a source pin actively REQUIRED the bug: "the loop must
    read the hash from the pre-pass, not recompute" (PR #3393 —
    `scripts/verify-cache.mjs`). Checkable: for anything hoisted out of
    a loop or moved ahead of side-effecting work, what can change between
    where it now runs and where its result is used — and is the value an
    estimate (safe to take early) or a record of what actually happened
    (must be taken at the time)?
15. **A test that cannot pass on the CI leg that runs it** — it uses a
    Windows-only cmdlet parameter (`Start-Process -WindowStyle`, `-Verb`) or
    a Windows-only API, and the author ran it only on Windows, while the leg
    that executes it is Ubuntu pwsh (CI's Windows leg runs `test`,
    `test:server` and `test:hooks`, never `test:scripts`). The author's
    green run proves nothing about the runner (PR #3404 pass 4: three
    `Stop-ProcessTreeByLiveness` Pester cases died with `NotSupportedException`
    on `-WindowStyle`, 99 pass / 3 fail on the required leg). The fix is
    never a Windows-only skip — that leaves the test running in no leg, and
    `$IsWindows` is `$null` on Windows PowerShell 5.1 so the naive skip also
    skips there. Splat the Windows-only parameter conditionally
    (`$PSVersionTable.PSEdition -eq 'Desktop' -or $IsWindows`). Checkable:
    for every new test, name the CI leg that executes it and whether anything
    in it is unavailable there.
16. **An ordering fix whose snapshot and queue position are taken in different
    ticks** — a per-path write queue is added so "last writer wins" matches
    call order, but the value is snapshotted before an `await` (a book-dir
    verification, a lock) and the queue slot is claimed after it. Two callers
    whose awaits resolve out of order enqueue in the wrong order, so the
    OLDER snapshot is written last; the queue serialises the writes and still
    loses data. Every test with a uniform delay is green (PR #3430 passes 1-2,
    interim edits rolls in `routes/analysis.ts`). Checkable: for each queued
    write, is the value read in the same synchronous step as the enqueue (no
    `await` between), and does a test make the FIRST caller's await slower
    than the second's with distinct snapshots?
17. **A clear on one phase's success path that does not check which phase
    the record came from** — a failure record is cleared when a later phase
    completes for the chapter (here: Phase 1 clears any `failedChapterIds`
    entry). Harmless while the phases run in sequence, because a chapter
    reaching Phase 1 has necessarily passed Phase 0; wrong once they overlap.
    In pipelined mode Phase 1 dispatches off a watermark (the highest Phase-0
    index completed, not a contiguous prefix), so a chapter whose own Phase 0a
    failed is still attributed, and its Phase-1 success erased the cast-phase
    record the resume needed to re-cast it (PR #3439 pass 3,
    `routes/analysis.ts`). Checkable: for every clear, name every phase that
    can have written the record, and ask whether this phase's success is
    evidence that THAT phase's failure is fixed — and whether a test
    interleaves the two phases for one chapter rather than running them in
    order.
18. **A hand-off tested by calling the receiver directly** — the producer
    is meant to cause a later step (a subset Retry that "hands off to the
    main resume"), and the test invokes that later step itself, so it cannot
    see that the product's real trigger never fires. Here the trigger was the
    view's auto-resume, which waits for every failed row to clear; the Retry
    kept its row, so the main run was never re-POSTed, while the test that
    called `runMainAnalyzerJob` itself passed (PR #3439 pass 3,
    `src/views/analysing.tsx`). Checkable: for every "X then Y resumes"
    claim, find what actually starts Y in the product, and ask whether a test
    reaches Y through that trigger (the view harness with the real slice and
    middleware) or only by calling it.
19. **A sentinel that is also a valid value** — a marker meaning "none" or
    "not recorded" (an empty array, `0`, `''`, `null`) is also something the
    field legitimately holds, so the reader cannot tell "never written" from
    "written as empty". In `server/src/routes/analysis.ts` the Phase-0
    failure catch wrote `chapterCast[id] = []` as the cast-failure marker,
    but `[]` is also a real cast for a narration-only chapter (cast detection
    succeeded and found no characters). `isPhase0aCoverageComplete` read every
    `[]` as "cast missing", so a Retry or Re-analyse on a book with a
    narration-only chapter never reached Phase 1 (test P-theta). #3435 makes
    the failure record's `phase: 'cast'` the discriminator, passed in as
    `castFailedIds`.
    Checkable: for every default or "empty" value a reader branches on, ask
    whether a real writer can produce exactly that value, and whether a test
    seeds that case.
20. **A flag read as "phase N finished" that is written before phase N** —
    a completeness marker set on entry to, or in the middle of, the step it
    vouches for, so an interrupted or refused step leaves the flag claiming
    success. In `server/src/routes/analysis.ts` the subset persist set
    `takesPersisted`/`confirmReached` before the S14 gate had passed, so a
    `resume_required` exit left the book marked as having reached Confirm;
    the fix sits inside S14's pass branch (`if (wroteStateJson)`) (#3435).
    Checkable: for every marker, find the write site and ask whether it sits
    inside the success branch of the last step the marker is read as proving,
    and whether a test fails that step and asserts the marker is absent.
21. **A derived "not done" list computed from a store that isn't the record
    for every book it's applied to, so an absent store reads as "nothing
    done"** — the list is correct where its source exists and silently wrong
    where it does not. `server/src/routes/book-state.ts` built
    `unattributedChapterIds` from the analysis cache alone, and a missing
    cache loads as `{ chapters: {} }`, so a confirmed sample book with no
    cache showed every chapter as unfinished; the fix treats
    `manuscript-edits.json` as authoritative past Confirm (#3435, PR #3505
    gate pass 1).
    Checkable: for every derived list, name the store it reads, and ask what
    it reports for a book where that store is absent or was never written.
22. **Test cleanup that deletes a directory the code under test is still
    writing to fire-and-forget** — the test passes its assertions, then the
    teardown races the detached writes and fails intermittently. The
    plan-287 `afterEach` in `server/src/routes/analysis.test.ts` `rmSync`'d
    the book dir while `endJob`'s detached `persistTerminalSnapshot` write was
    still landing (ENOTEMPTY, 1 run in 3); fixed by awaiting the recorded
    `withVerifiedBookDir` promises. That covers the snapshot write only; the
    last-outcome write (`tryResolveVerifiedBookDir`) of a registered job is
    not awaited (#3435, PR #3505 gate pass 1).
    Checkable: for every `afterEach` that removes a directory, list the
    fire-and-forget writes the code under test can still be making into it,
    and confirm the test awaits them.
23. **A completion moved onto a promise chain that outlives its view** — in
    `src/views/analysing.tsx` a Retry's `.then` began calling the shared
    `completeRun`/`onComplete`; the main run's call sat behind an unmount
    guard (`cancelled`) but the Retry's chain did not, so a late Retry result
    hydrated whichever book was open and could persist one book's roster into
    another's cast.json. Pass 2's fix covered only the `.then`/`.catch`/
    `.finally` completion; pass 3 found the Retry's stream callbacks and the
    Generate view's flows still unguarded, closed in 50dbb2cc (#3435, PR
    #3505). Checkable: when a completion/dispatch is moved or added onto an
    async chain, find the guard the original call site had against unmount or
    navigation and confirm the new site has it too, with a test that resolves
    the chain after unmount. A "fixed" claim covers only the call sites it
    names: list every callback and flow that writes on the same chain, not
    just the one that was reported.
24. **A guard tied to component lifetime when the rule is about what the
    screen shows** — `src/views/analysing.tsx`, PR #3505 gate pass 3: a
    `mountedRef` guard on a Retry's completion both let too much through (the
    unkeyed route element survived a book switch, so A's result routed B to
    A's Confirm) and blocked too much (returning via the pill mounted a new
    instance, so the old one skipped completion and left a stale screen);
    fixed by reading `ui.stage` at resolution (`bookOnScreen()`), scoping
    snapshot writes by manuscriptId, gating store writes with
    `selectIsOpenBook()` (`src/store/open-book.ts`), and keying the
    Generate/Analysing route elements by bookId. Checkable: for every async
    guard, state the rule it enforces in terms of what the user sees; if the
    guard is about component lifetime, find the route param change that keeps
    the instance and the remount that starts a new one, and test both.
25. **A guard that checks which book the screen shows, while the write lands
    in slices — or on disk — that still hold the previous book for one state
    read** — PR #3505 gate pass 4: `AnalysingRoute`'s `onComplete` routed by
    `ui.stage` but loaded the payload into the cast/chapters/manuscript slices
    that still held another book (`src/routes/index.tsx`), and the Generate
    gate refused on the stage alone, dropping a result its own slices should
    take; fixed by deciding late writes by which book the slices hold
    (`selectIsOpenBook`, `src/store/open-book.ts`, which compares
    `manuscript.manuscriptId`). Pass 5: Confirm's auto voice-match effect
    (`src/components/layout.tsx`) fired on `confirm/A` with the previous
    book's cast before A's read landed, and its `applyVoiceMatches` is
    persisted to the book the stage names, so B's cast was written to A's
    cast.json; fixed by waiting until `manuscript.bookId === bookId`. The
    background and manual emotion detection (`runProsodyPasses` `canApply`,
    `src/store/prosody-thunk.ts`) had the same shape (#3435, PR #3505 gate
    passes 4-5). The general class is tracked as design issue #3519 (no
    explicit loaded-book identity on the slices). Checkable: for every async
    write into a book-scoped slice or a persisted action, name (a) which book
    the screen shows, (b) which book the slices hold, (c) which book the
    persistence middleware will save to — and test with the stage and the
    slices moved independently, including with the real persistence
    middleware so a disk write to the wrong book is visible.
26. **A job started under a condition, but tracked and cancelled by when it
    started, in a single slot** — `src/components/layout.tsx`, PR #3505 gate
    pass 7: the open trigger's background emotion run was started only while
    its book was open on Confirm or Generate, but nothing stopped it when that
    stopped being true, and the yield tracker (`prosodyBackground`) was one
    slot that the next background run overwrote. A second instance silently
    untracked the first, so the first's yield or cancel never fired: it kept
    applying annotations to a book being rendered or re-analysed, and opening
    three books in turn left three whole-book runs in flight. Fixed in
    b3bf65be by aborting the run the moment its book stops being the open
    trigger's book (`selectOpenProsodyBookId`) or an analysis starts for it,
    which also makes the single slot sufficient (#3435). Checkable: for every
    detached job, name the condition it may run under; ask what stops it when
    that condition ends; and ask what a second concurrent instance does to the
    first's registration.
27. **A sync-to-async conversion that drops error handling the sync API did
    implicitly** — `scripts/lib/bounded-spawn.mjs`, PR #3705 gate pass 2:
    `spawnSync` with `input` absorbed a stdin write failure (EPIPE/EOF, a
    child that exits without draining) into `r.error` and still returned the
    child's own status; the async `child.stdin.end(input)` raised it as an
    unhandled `'error'` event that crashed the host (`write EOF`). Fixed with
    a stdin `'error'` handler that ignores the benign codes and rejects on
    the rest. Checkable: for every sync call replaced by an async one, list
    what the sync version returned or swallowed instead of throwing (`r.error`,
    a status, a buffered result) and confirm the async path handles each, with
    a test where the child exits before reading its input.
28. **A timeout that cannot fire because the wait it bounds blocks the event
    loop** — PR #3705 gate pass 1: the e2e test's bound was a node:test
    `{ timeout }` and then an async spawn bound, both wrapped around a
    blocking `spawnSync` git call, so no timer could run until the call
    returned and a hang produced silence, not the named failure; fixed by
    making the spawn itself async (`boundedSpawn`). Checkable: for every
    timeout or deadline, find the call it is meant to bound and confirm that
    call yields to the event loop; a bound around a `*Sync` call is decorative
    unless it is the call's own `timeout` option.
29. **A lock keyed by a path resolved BEFORE acquisition** — PR #3706 pass 2
    (#3700): `state-json:<book dir>/state.json` was keyed by the folder a
    request had resolved before it queued. Once the holder moves or deletes
    that folder (a folder-renaming PUT, a DELETE), every waiter acquires a key
    naming a path that is no longer the book, and queuing makes that certain
    rather than a race. Waiters then either wrote their stale snapshot back
    (resurrecting a deleted book, or leaving two folders with one bookId) or
    answered 200 for a write that never happened (a reparse wiping the moved
    book's analysis cache by manuscript id). Checkable: for every lock whose
    key is derived from a path or id resolved earlier, ask what the holder may
    move or delete while you wait, and what each waiter does when the thing it
    re-reads is absent; test by holding the key, moving or deleting the
    target, then releasing, and assert a refusal with nothing written.
    The same hazard runs the other way, for the lock HOLDER: its steps after
    the lock is released, against a path it resolved before it (a change-log
    write, a cast delete, a slug rewrite), land in a folder a queued
    folder-move has since vacated, recreating the old folder (PR #3706 pass 4).
    Fixed for moves by `book-op` + `book-jobs` (#3711): a move/delete holds
    `book-op:<bookId>` exclusively and is refused while a long job is registered.
30. **An op list computed before a later pass changes its keys, then patched
    only for the entries it already has** — `server/src/workspace/restructure.ts` (`postProcessRestructure`),
    PR #3594 gate pass 3: the audio rename ops were computed from the first
    slug transform, then the prune renumber and the generic-title retitle
    changed more slugs but only patched ops that already existed, so a chapter
    renamed ONLY by a later pass kept its stale audio, `.previous` takes and
    sidecars (a merged chapter could even play another chapter's audio); fixed
    in 0c6d9a2b by moving files with the slugs the post-passes change.
    Checkable: list every later pass that changes a key the op list is keyed
    on, and for each ask whether an entry renamed ONLY by that pass gets an
    op; test with a fixture where the later pass is the sole renamer.
31. **A reference-identity check used to mean "unchanged since X" in a store
    where every write replaces the reference** — `src/views/restructure.tsx`
    (`applyResponse`), PR #3594 gate pass 4: the sentence remap skipped when
    the book's sentences were no longer the same array as at click time, but
    under Immer any same-book write replaces the array, so the skip fired on
    unrelated writes (a background emotion-detection run) and the work it
    dropped was never retried, saving sentences with stale chapter ids; fixed
    in 3723e4f6 with a `hydrateSeq` counter that moves only on a re-hydrate. Checkable: for every `===` /
    `Object.is` guard on store state, ask what ELSE replaces that reference;
    then ask whether the work the guard drops is retried. Test by making an
    unrelated write between capture and use.
32. **A debounced save that captures its payload when the action fires, racing
    a server-side rewrite of the same file, where the client's in-memory
    correction is never itself saved** — `src/views/restructure.tsx` and the
    persistence middleware, PR #3594 gate pass 5: a manuscript edit queued
    before (or during) a restructure was built from the old chapter ids and
    sent one debounce later, so it landed AFTER the route's own rewrite of
    `manuscript-edits.json` and put the old ids back on disk, while the client
    fixed up only its in-memory sentences and never saved them. Fixed in
    2fc93b50 by flushing and awaiting the book's queued saves before the
    request, and saving the remapped state after the response. Checkable: for
    every server route that rewrites a file the client also saves, ask what a
    save queued before the rewrite does when it lands after it, and whether the
    client re-saves its corrected state. Test with a slow or debounced PUT
    queued around the rewrite and assert on the final disk state.
33. **A cancellation that sends a cleanup write at the same moment as the
    operation that caused it, through a route whose read-modify-write of the
    same file is not under the operation's lock** —
    `src/components/detect-emotions-button.tsx` (`markUnfinished`), PR #3594
    gate pass 6: starting a chapter restructure aborted a running emotion run
    synchronously, and the abort path sent `PUT /state {prosodyAnnotated:false}`
    in the same tick as the restructure's own `POST`. The state PUT read,
    patched and rewrote `state.json` without the lock the restructure held, so
    in 8 of 20 runs the pre-merge chapter list was written back over the
    restructure's. The compensating write was sent BY the cancellation the
    operation itself triggers, so it overlaps the operation by construction.
    Fixed in 982a59d9 (the state and manuscript PUT slices take the book lock)
    and c3c63f90 (the client holds the mark until the restructure ends).
    Checkable: for every write an abort or cancel path sends, name the server
    write it can overlap and whether both routes take the same lock. Test with
    both requests against the real routes, started in the same tick, and assert
    on the files.
34. **A read path that "heals" by rewriting a whole file from an unlocked
    earlier read, so every reader is a potential writer** —
    `server/src/workspace/scan.ts` (segments backfill, srv-35 uuid mint), PR
    #3594 gate pass 6: `findBookByBookId` and `scanLibrary` read `state.json`,
    derived missing chapter fields from the audio sidecars, and rewrote the
    entire file. Any locate, including the one the state PUT does, could revert
    a concurrent locked writer's chapter list with its stale copy. Fixed in
    27c1297c: the heal re-reads under the book lock and fills only unset fields
    of chapters whose id and slug still match; 9490ed06 pins the re-read-to-write
    window with a lock-respecting writer. Checkable: for every function a read
    path calls that writes, ask what lock it holds across its read and its
    write, and whether it writes back its own earlier snapshot or a fresh one
    merged field by field. Test by landing a locked writer between the re-read
    and the write, and assert it survives.
35. **A lock added to a read path's write makes the caller wait, but the caller
    keeps its pre-wait snapshot, so its own later write is guaranteed to land
    last** — `server/src/workspace/scan.ts` (`backfillAudioModelKeysFromSegments`
    returning `{ state: upgraded }`), PR #3594 gate pass 7: 27c1297c made the
    segments heal queue on the book lock behind an in-flight restructure and
    merge correctly once it had the lock, then returned the read from BEFORE the
    wait plus the fills, discarding the fresh merged state. Every caller that
    wrote `state.json` from the located state then wrote the pre-restructure
    chapter list, and wrote it after the restructure by construction: the
    revert went from 11 of 40 runs to 40 of 40. The lock turned a race into a
    certainty. Fixed in 07f97a6d (the heal returns the state it merged under the
    lock and re-locates a book that moved). Checkable: wherever a lock is added
    to a function that returns state, ask which snapshot it returns, and whether
    a caller that waited on the lock starts from the post-wait file. Test with
    the caller's own write after the wait, and assert on the end state.
36. **A refusal the caller cannot see, so the writes that go with it record an
    edit that never happened** — `src/store/restructure-guard-middleware.ts`
    (returned `undefined` for a refused action), PR #3594 gate pass 7: Script
    Review Apply marked ops resolved in the server ledger that were never
    applied, Reassign lines logged a `boundary_move` per chapter and closed as
    done, and re-upload Apply cleared the title overrides and navigated to
    Listen, all because the manuscript action they dispatched was dropped
    without a signal. A silent refusal is not safe just because the refused
    action is harmless: the caller's other writes assume it succeeded. Fixed in
    bdf0d7d6: the surfaces disable with a reason and check the live flag before
    any side write, and the guard toasts. Checkable: for every middleware or
    guard that drops an action, list its dispatch sites and what each does next;
    a dropped dispatch must be visible to the caller or checked before the
    caller's side writes. Test against the real store with the guard on, and
    assert that nothing was resolved, logged, or closed.
37. **A write moved later to fix an ordering race strands the side effects that
    ran before it when a step in between fails** -- `server/src/routes/
    book-state.ts` (replace-manuscript), PR #3594 gate pass 8: 39bfe13f moved
    the `state.json` record behind the cast / audio / revisions work so it could
    be taken under the book lock, but the route had already written the new
    manuscript file and unlinked the old one. A rejection from any of those arms
    now left `state.json` naming the deleted file, so the book could not be
    hydrated after a restart, while the 500 suggested nothing had happened.
    Fixed in 858e37d4 (the old file is unlinked only after the record lands, and
    the new one is removed if it never did). Checkable: when a diff moves a
    write later, list every side effect that now runs before it (file writes,
    deletes, renames, cache wipes) and ask what is left on disk if each step in
    between throws; test with a rejecting step and assert that what
    `state.json` names exists. The same shape applies to moving a write earlier.
38. **A write staged against a location resolved before the lock, committed by a
    step that re-resolves the location inside the lock** -- `server/src/routes/
    book-state.ts` (replace-manuscript / reparse), PR #3594 gate pass 9:
    572f26fa moved the upload's write into the locked step but built its paths
    from the `bookDir` the route resolved before any lock, while the locked step
    re-located the book by id and recorded `manuscriptFile` against the new
    folder. A folder-renaming write that landed during the destructive arms left
    the record in one folder and the file in another (409 after a restart, or a
    silently lost same-extension upload). 47c23fc2's in-step refusal
    (absent-book 404 when the located folder differs) was not enough: the
    destructive arms had already run, so the moved book lost its cast, audio and
    cache and the user got a false "Book not found". Fixed in pass 10 by refusing
    the rename up front (409 while a ref-counted reparse marker is set); the
    in-step check stays as a backstop. Checkable:
    for every locked step that locates the target again, list each earlier side
    effect and path that was derived from the pre-lock location and ask whether
    the two can name different places; test by forcing the move between the two
    (hold one of the earlier steps open) and assert nothing was installed and
    the moved book is untouched.
39. **A book-folder writer outside `withBookOp` and outside a `runBookJob`
    `fn`** — #3711 / plan 288. The writer is a quick operation that takes no
    `book-op`, or a long job that never registered, or one whose write escapes
    its registration: an un-awaited child that writes the book after the parent's
    token is released (generation's `afterChapterFinalized`, scoring), a
    registration released at a deadline while its units still run (analysis's
    `MAIN_DRAIN_DEADLINE_MS`), or a book resolved before the lock (`findBookBy*`
    ahead of `withBookOp`, a `peekBook` result fed into a write). A folder move
    then lands mid-operation and the next write recreates the old folder.
    Checkable: for every route or job that writes under a book folder, hold its
    `book-op` or its job (gate the work), queue a rename/delete, and assert the
    rename waits (quick) or gets 409 `book_busy` (long) with the old path never
    recreated; also confirm the token is released on every exit path (sync throw,
    early return, rejection) and not before the last child settles.
40. **A shared index or cache seeded from a caller-supplied hint, so one
    caller's guess becomes every caller's answer** — PR #3714 pass 1 (#3711,
    `book-op-lock.ts` `accept()`): a resolve accepted the caller's `hintDir`
    and then wrote it into the process-wide `bookId -> bookDir` index. A
    startup sweep locks each walked folder by its own path as the hint, so for
    a bookId two folders carry it indexed the SECOND twin; every later
    resolve-by-id then wrote the twin the unlocked first-match GET does not
    show. The hint was correct for that one caller and wrong as a shared
    answer. Pass 2 found the same shape reachable through a swallowed read
    error: a walk that could not read one folder counted as authoritative
    discovery. Checkable: for every write to a shared map, cache or index,
    list where the written value came from — authoritative discovery (a full
    walk that saw every candidate, the key's own verified entry) versus
    caller-supplied input (a hint, a request param, a walker's current
    folder, a partial walk) — and confirm only the former writes it; then
    test by resolving once through the non-authoritative input and asserting
    the next resolve WITHOUT it still answers what the unlocked reader does.
41. **A fail-closed guard whose scope is wider than its uncertainty — one
    unreadable, unrelated record blocks every operation** — PR #3714 pass 3
    (#3711, `book-op-lock.ts` `resolveBook`): pass 2 rightly stopped a
    `state.json` read error being read as "not this book" (catalogue 1), but
    the fix failed the whole resolve on ANY unreadable folder the walk passed,
    including folders that could not change the answer. One `EBUSY` or
    `EISDIR` sibling then 500'd every autosave, rename, delete, job
    registration and peek of every book sorting after it, permanently (that
    book could never become indexed), and blocked every import. The
    uncertainty was one folder's identity; the failure was the library.
    Checkable: for each fail-closed branch, name what the unknown input could
    change about the answer, and confirm the operation fails only when the
    unknown could change THIS operation's outcome (the target itself, a known
    twin, an id it might carry); then test with an unreadable record that
    cannot matter (an unrelated sibling sorting first) and assert the
    operation still succeeds, alongside the case where it can matter and must
    still fail.
42. **A cache fill whose read precedes an invalidation and whose write follows
    it reinstates the invalidated value** — PR #3714 pass 6 (#3711,
    `store/manuscripts.ts` `getOrHydrateManuscript`): the hydrate read and
    parsed the manuscript with no lock held, then stored the record
    unconditionally. A bundle overwrite's eviction (or replace-manuscript's
    `putManuscript`) that landed during the parse was undone by that store, so
    the replaced manuscript went back into memory until a restart, and a
    chapter restructure rebuilt `state.chapters` from it. The invalidation was
    correct and locked; the fill raced it from outside the lock. Checkable: for
    every cache write, does it verify nothing invalidated the key since its
    read began (a per-key version or generation captured before the read and
    compared before the write, or the fill held under the writer's lock)?
    Then test by gating the fill between its read and its write, landing the
    invalidation, releasing, and asserting the cache holds the new value.
43. **An equality key frozen at write time, compared against a producer whose
    change is exactly what triggers the comparison** — PR #3836 pass 1 (#3828,
    `refreshChapterTitles`): the title refresh paired a restructured book's
    chapters with a fresh parse by exact body text. The hint bodies were frozen
    when the restructure ran; the refresh only runs after a title-parser bump,
    i.e. when the parser changed, and a title-parser change is precisely what
    moves text between a title and its body (the v1 to v2 subtitle merge). The
    chapters whose titles changed were the ones that stopped matching, kept
    their old title, and the version bump was still recorded, so the refresh
    never retried. Every test restructured and refreshed under the SAME parser,
    which is not the condition the code runs under. Checkable: for every
    comparison of a stored value against a freshly produced one, ask what
    event triggers the comparison and whether that event changes the producer
    (a parser version, a normaliser, a schema); if so, key on something the
    producer's change cannot move (a recorded origin, an id), and test by
    rewriting the stored value to what the OLD producer wrote before the
    comparison runs.
44. **A best-effort cleanup that becomes a correctness dependency once a new
    reader treats the leftover as evidence** — PR #3836 pass 2 (#3828,
    reparse's `removeManuscriptHints`): the delete was best-effort, logged and
    swallowed, justified by "a leftover file can never validate against the
    reparsed chapters, so it is housekeeping". True while nothing read the
    leftover. The new title refresh read it and treated "present but invalid"
    as "skip without bumping", so a leftover a failed delete left behind
    blocked the refresh of a plain fresh parse on every GET. Checkable: when a
    change adds a reader of a file, list every writer or cleaner of that file
    that is documented as best-effort or harmless-if-skipped, and for each ask
    what the new reader does with the leftover; then test by seeding the
    leftover (a restored copy of the deleted file) and asserting the reader's
    outcome, alongside the genuinely stale case that must still be refused.
45. **Client-side retention of a full-slice snapshot replayed after writes the
    client never sees — each bookkeeping fix opens the next gap** — PR #3775
    pass 5 (#3421 / #3784, plan 289): a failed save was kept and re-sent as a
    whole-slice snapshot at an arbitrary later time, with a growing set of
    per-field "seen / landed / superseded / parked" records to decide whether
    the replay was still safe. Other writers (Library Edit, voice override,
    another tab), a re-parse or re-import, and a request whose outcome the
    client never learned (a lost response) all move the book without the
    client seeing, so every record that closed one gap named a new one (N5 to
    N8). The remedy was a server-side precondition (per-field revision tokens
    checked inside the write's own lock span), not more client state.
    Checkable: for any client structure that holds a write for later, list
    every writer of the same data that does not pass through it, and ask what
    the replay does after each; if the answer depends on the client having
    observed the write, the check belongs on the server. Test by landing that
    writer between the failure and the replay and asserting the replay is
    refused and the newer value stands.
46. **Two outcomes gated on independent conditions that leave a third case with
    neither** — PR #3775 pass 6, P6-1 (#3784, `persistence-middleware.ts`):
    a failed book-details save was rolled back only if the book was still
    open, and kept only if the failure was retryable (not a 4xx). A 4xx that
    arrived after the user left the book met neither condition, so `saved`
    kept claiming the refused title while the toast said the save failed.
    Checkable: for each failure path, write the table of the conditions the
    outcomes are gated on (here open/left x retryable/refused) and confirm
    every cell lands in exactly one outcome, not zero; then test each cell,
    especially the one reached only by an unusual ordering (refused after
    leaving).
47. **A restore or import path that carries back the salt or epoch the design
    relies on rotating** — PR #3775 pass 6, P6-2b (#3784,
    `auto-backup.ts` `restoreBackup`): a token scheme salted with a per-book
    `editEpoch` that every wiping writer rotates. A backup restore wrote the
    snapshot's whole `state.json` (`{ ...parsed, ... }`), bringing the old
    epoch back, so tokens from before an intervening re-parse matched again
    and a kept `castConfirmed: true` replayed onto a book with no cast.
    Checkable: for every server-owned salt, epoch, nonce or version, list
    each writer that replaces the file holding it wholesale (restore, import,
    bundle overwrite, sync) and confirm each mints a fresh one rather than
    spreading the incoming copy; test by restoring a snapshot taken before a
    rotation and asserting the epoch differs from the snapshot's.
48. **A per-field fact (a revision token) applied per request: an older
    request's success hands its whole revision to a newer partial send** — PR
    #3775 pass 7, R1 (#3784, plan 289 C3, `persistence-middleware.ts`): on any
    200, every newer retrying sequence of the key took `res.revision` as its
    base. That revision holds the token of every state field as of the landed
    write, so a `{castConfirmed}` write's revision also carried the title
    token, including an outside title write the newer `{title}` retry had never
    read. The retry was accepted and reverted the outside write and its folder
    rename, with no toast. Checkable: wherever a token, version or other
    per-field fact is copied from one request's response onto another request,
    list the fields the source request actually carried and the fields the
    target reads, and confirm only the intersection is copied. Test by
    landing an outside write to a field the source did not carry between the
    two requests and asserting the target is refused.
49. **The user's own landed-but-unacknowledged save refuses their next edit** —
    PR #3775 pass 7, R3 (#3784, plan 289 C3): a fresh edit was made conditional
    on its first attempt, on a base learned before an earlier same-key send of
    the user's own had landed (its 200 still in transit). The server answered
    409 `stale_revision` against the user's own write, the toast blamed
    "elsewhere", and the edit was discarded. `main` and the previous head both
    sent that attempt unconditionally. Checkable: for every request that
    carries a precondition, ask whether an earlier request of the same writer
    could have landed without the client having seen its answer (a lost or slow
    response, a retry in flight), and whether that write moved the token the
    precondition names. A base is only valid if no such request is outstanding.
    Test by holding the earlier request's response, landing the next edit, and
    asserting it is neither refused nor sent against the stale base.
50. **A hold-and-rebuild release that re-commits only part of what it held, or
    keys its release on a snapshot every hydrate wipes** — PR #3775 pass 9,
    P9-1 and P9-2 (#3784, plan 289 C7, `persistence-middleware.ts`): sends of a
    book marked for a full re-read were held and released at the read's
    hydrate. The release re-committed only the unbased entries, on the read's
    values, so a based entry landed later was never shown (the screen kept the
    read's value) and the user's next commit sent that stale value back; when
    the release did re-commit, the eight-field build replaced a based entry
    with the read's value, so it never landed. The release also read the typed
    draft from `lastCommitted`, which every hydrate deletes, so a second mark
    while the read was in flight made the next release find nothing and drop
    the held commits with no toast. Checkable: for any code that holds a client
    write and later releases it, list every entry in the held set and confirm
    the release handles each kind (based and unbased) the same way, and
    identify what state it reads at release time and whether a hydrate, a
    second mark or a book switch can reset that state before the release runs.
    Test by holding two entries of different kinds, forcing a second mark
    during the read, and asserting every held value reaches disk or is
    reported, and that the screen shows what is on disk.
51. **An unbounded hold on a client write, released after the user left and
    came back, replays it unbased past writes the client never saw** — PR #3775
    pass 9, P9-3 (#3784, plan 289 C7): the hold had no bound, and the full read
    that releases it runs only for the open book, so a live edit made in the
    marked window waited until the book was reopened and was then sent with no
    base. A Library Edit made in between was reverted, and a held
    `confirmCast` landed on a re-parsed book the edit epoch could not guard,
    since the replay carried no base. A tab closed first lost the edit
    silently. This specialises 45. Checkable: for every hold, find its release
    condition and ask what happens if the user leaves before it fires; a held
    live edit that is released later must either carry the base it was made
    against or never be held. Test by holding an edit, leaving the book, making
    an outside write to the same field, reopening, and asserting the outside
    write survives.
52. **A refused optimistic value stays in the client store and is re-sent
    unbased by the next whole-snapshot build** — PR #3775 review pass 8
    (https://github.com/dudarenok-maker/Castwright/pull/3775#issuecomment-6411646110),
    P1 (#3784, plan 289): a save refused for an outside write left the user's
    optimistic value in the store, so the next send, which rebuilt the whole
    snapshot, carried it with no base and reverted the very outside write the
    refusal protected. A hold until re-read was tried first and failed (see 50
    and 51). The remedy that shipped sends only the fields the user typed
    (ae6bb325). Checkable: for every refusal path, ask what the client store
    holds afterwards and whether any later build re-sends it; a rebuild from
    the whole slice must not carry a value the server refused. Test by
    refusing a save, making an outside write to the same field, triggering
    the next send from another edit, and asserting the outside write survives.
53. **A combined send gives up with the book open, and a later cleanup discards
    a unit that rode in the same send** — PR #3775 review pass 8
    (https://github.com/dudarenok-maker/Castwright/pull/3775#issuecomment-6411646110),
    P2 (#3784, plan 289): when a send combining several handlers' units gave
    up, the toast named one handler's fields, and the cleanup that followed
    (the full-read drop) silently discarded another handler's unit that had
    gone in the same send. Checkable: for every give-up of a combined send,
    list each handler whose unit rode in it and confirm the toast, the
    rollback and every later cleanup cover all of them, not the first. Test by
    combining two handlers' edits in one send, forcing the give-up with the
    book open, and asserting both are reported and neither is dropped
    unannounced.
54. **A resync read wipes client-only state it cannot restore, which makes a
    protection upstream of it unobservable** — PR #3775 review pass 10
    (https://github.com/dudarenok-maker/Castwright/pull/3775#issuecomment-6453919855),
    PB (#3784, plan 289 C7): the full re-read a stale refusal asks for
    hydrated the open book's details with `draft = null`, so the user's
    uncommitted typing, and a draft a failed save had just restored, were
    gone with no toast. Disk never held either, so the read could not put
    them back. It also hid this round's precision: a mutant that pruned every
    typed field on any stale refusal survived the whole suite, because the
    restored draft that would show the difference was wiped. Checkable: for
    every resync read, list the client state it resets and ask whether disk
    can restore each piece; a reset of unsaved input or of a just-restored
    value is a loss, and any guarantee about that state is untestable while
    the reset stands. The list includes state that is not on screen: review
    pass 11
    (https://github.com/dudarenok-maker/Castwright/pull/3775#issuecomment-6464372461),
    P11-2, found the fixed read still deleting the pending commit snapshot
    (`lastCommitted`), the record a failed save's rollback restores the
    typing from, so a save queued or in flight across the read lost its
    typing when it then failed. Test by leaving unsaved input (or a
    rolled-back draft, or a save still in flight) in place, triggering the
    resync, and asserting the input survives, and is restored if that save
    fails, while the read still refreshes every field the user is not
    editing.
55. **An identity check keyed on an id the system reuses after a delete and
    re-create** — PR #3775 review pass 11
    (https://github.com/dudarenok-maker/Castwright/pull/3775#issuecomment-6464372461),
    P11-1 (#3784, plan 289 C7): the re-read rule of 54's fix kept the details
    draft when the read was of "the same book", decided by `bookId`. A book id
    is its author/series/title slug, so deleting a book and importing one
    with the same slug reuses the id, and the deleted book's unsaved typing
    showed on, and was saved into, the new book. The delete handler's own
    comment named the reuse. Checkable: for every "is this still the same X"
    check, ask whether the key can be reissued to a different X (a slug, a
    name, a path, a recycled counter) and, if so, key it on something only
    the original holds. Widened by review pass 12
    (https://github.com/dudarenok-maker/Castwright/pull/3775#issuecomment-6481083193,
    P12-1): pass 11's fix keyed it on the manuscript id, on the claim that
    every import mints one, but the portable-bundle import keeps the bundle's
    `manuscriptId` (and its `bookId`) when they are free, as they are after a
    delete, so a book re-imported from its own bundle was again "the same
    book". A key that one create path copies from an export (a bundle, a
    backup, a template) is not something only the original holds: enumerate
    every create path and check which keys each one mints and which it
    copies. Where none is minted on every path, act at the delete instead
    (here the delete clears the draft in its own tab), and record what that
    leaves open (another tab's delete). Test by deleting X, re-creating one
    under the same key on every create path (here a file import and a bundle
    import), and asserting nothing of the old X carries over, with a control
    that an operation which keeps the identity (a re-parse) still counts as
    the same X.
56. **A once-guard re-armed on a broad signal, without checking whether the
    guarded action already applied** — PR #3775 review pass 13
    (https://github.com/dudarenok-maker/Castwright/pull/3775#issuecomment-6492345913),
    P13-1 (#3784): Confirm's automatic voice match runs once per visit,
    behind a `voiceMatchFiredFor` ref. A fix made it wait while the book was
    marked for a full read and, to recover a match whose result a mark had
    cancelled, reset the ref on any mark. Nothing checked whether the match
    had already landed, so a later mark (the language guard's Save, a stale
    refusal of one of the book's saves) ran it again, and its result replaced
    the voices the user had picked since, locked ones included, and saved
    them. The comment, the plan and the PR body all described the narrow
    case ("a mark that cancels a match already out"), and the code did the
    broad one. Checkable: for every reset of a once-guard (a fired-for ref,
    a done flag, a dedup set), list every source of the signal that resets
    it, and ask what happens when it fires after the guarded action has
    applied and the user has acted on its result. A re-arm should key on
    "the result never applied", not on "something happened". Test by letting
    the action apply, making a user edit over its result, firing the signal,
    and asserting the action does not run again and the edit stays on screen
    and on disk.

62. **An exact comparison against a value re-derived from a producer that has
    changed since the stored copy was made** — PR #3835 passes 1-4 (#3829,
    `workspace/restructure.ts` `parseTitlesPairWithState`): state.json holds
    chapter titles as the parser wrote them at import; the check compared each
    to what TODAY's parser produces, position by position. Every unversioned
    parser change (entity decoding, heading normalisation) then read as a
    mismatch, and the refusal's advice (re-parse) destroys analysis, cast and
    audio, so a never-restructured book would have been locked out of work that
    was harmless before. Checkable: for every guard that recomputes a value and
    compares it to a stored one, has the producer changed since the oldest
    stored copy (git log on the producer, and whether its version constant
    moved)? If so, equality is not a safe test; and extending a shared check to
    a new caller widens who is exposed to that drift, so measure it on a book
    in an older producer's form before reusing it. Four rounds of rule changes
    did not settle which weaker test is safe; that design is tracked in #3837.
63. **An app-made placeholder compared as identity evidence** — PR #3835 passes
    2-3 (#3829, same function): the parser's fallback title for an untitled
    section is `Chapter N` (a position number), and a real heading elsewhere can
    carry the same text, so an untouched import was read as a reorder. A
    special case for the placeholder (exempt it at its own position) also
    exempted a real heading moved onto that position that happened to read
    `Chapter 1`. Any placeholder the app invents (a position-numbered title, a
    default name, a synthesized id) collides with real data of the same text.
    Checkable: for each value used as evidence of which item something is, can
    the app itself have produced it? If so, test a fresh, untouched import with
    the placeholder equal to a real value elsewhere (must pass), and the case
    where a real value of that same text sits on the placeholder's position
    (must still be caught), before trusting any exemption.

64. **A skip honoured where a value is tested as the subject, but not where the
    same value is read as evidence about another item** — PR #3835 pass 4
    (#3829, `parseTitlesPairWithState`): `titleOverridden` (the user's own
    wording) exempted a chapter from being checked, but that chapter's title
    was still used as the "home" of a parse title when deciding whether ANOTHER
    chapter had moved, so renaming a real "Chapter 1" heading made an app-made "Chapter 1" elsewhere look like that heading moved, and a book that was never restructured was refused.
    Any exemption (overridden, synthesized, excluded, unreadable) has two roles
    to decide: is the item itself checked, and may its value vouch for or
    against its neighbours? Checkable: for each skip in a comparison loop,
    find every other place the skipped item's value is read, and ask whether
    the skip should apply there too. Then test a skipped item next to a moved
    one, in both orders.

57. **A guard that protects the fields a decision names, while still writing a
    sibling field that other readers treat as the same decision** — PR #3905
    passes 1-2 (#3842, `applyManualMatch` / `applyVoiceMatches`): the owner's
    rule was "never replace a voice the user locked or tuned". The reducers
    guarded `voiceId` and `voiceState` but still wrote `matchedFrom`, and
    `matchedFrom` is what the hydrators, the Confirm Reuse tile, `declineMatch`
    and PUT `/state`'s denormalise key on, so the voice was replaced anyway one
    hop later. This is the write-side twin of the entry titled "A skip honoured where a value is tested as the subject, but not where the same value is read as evidence about another item". Checkable: for the field a
    guard protects, list every reader that decides the same thing from a
    DIFFERENT field, and confirm the guarded path writes none of those. Then
    test the guarded input through the full write chain (reducer, persist, PUT,
    disk), not at the reducer's own fields.
58. **A guard on a field the stage feeding it never carries, where the unit
    test hands that field in directly** — PR #3905 pass 2 (#3842,
    `linkSeriesReuseAtAnalysis` skipping a `voiceState: 'locked' | 'tuned'`
    row): the analysis route feeds the linker the analyzer's fresh roster,
    which has no `voiceState`, so the guard never fired in production while its
    unit test (which set the field on the input) was green. The srv-13
    `notLinkedTo` bug had the same shape. Checkable: for every field a guard
    reads, find the producer of the guard's real input and confirm it emits that
    field (or that a seed copies it from the prior record); then drive the test
    through the production composition (seed, link, merge), not the guard alone.

59. **A precedence rule between two async events enforced only when they
    arrive in the tested order** — PR #3913 passes 1-3 (#3827, book-meta
    landed-baseline): the rule "a landed save beats an older full read" held
    when the read's response was processed after the PUT's 200 (the read is
    stamped and the landed field wins), but not when the read was processed
    first, because the 200's write into the shown `saved` came too late to
    help and the read had already overwritten it. Each ordering is a separate
    code path; fixing one leaves the other, and a test written in the order the
    author had in mind passes either way. Checkable: for every "A beats B"
    rule between two async events, list both arrival orders and name the
    line that enforces the rule in each. Then write one test per order, and
    for the order the fix does not rely on, mutate the enforcing line away and
    confirm a test goes red; a backstop reached only by a hand-seeded reducer
    test is not coverage of the real ordering.

60. **A time limit copied from a sibling without the sibling's retry** — PR
    #3930 pass 1, finding 1 (#3916): ConfirmRoute copied Layout's
    `BOOK_READ_TIMEOUT_MS` bound but not Layout's backoff retry, so a save
    stalled past 15 s meant the entry re-read was never issued
    (`src/routes/index.tsx`). Layout's own loop (`src/components/layout.tsx`)
    retries with backoff after the limit, so there it ends one attempt; in the
    copy it ended the only attempt, so when the limit expired "later" became
    "never". (Not every source retries: Layout's revisions-only path gives up
    without a retry and relies on the 30 s poll to repair it.) Checkable:
    whenever a bound or timeout is copied from another call site, open the
    source and read what it does on expiry (retry, backoff, a fallback, a
    surfaced error); confirm the copy does the same, or names why it need not,
    and drive a test where the limit expires to see what then runs. Copying the
    retry is not the only acceptable remedy: the shipped one reads anyway on
    expiry, guarded by `castWrittenSince` so a read that post-dates a cast
    save does not hydrate over it. Copying the retry has two gaps of its own
    (PR #4008 pass 2): a retry with a FIXED per-attempt bound never lands a read
    slower than that bound (every attempt is aborted a second before it would
    answer, so `readWithRetry` kept 9 reads open-and-aborted where the control
    needed one), so drive a test where every attempt takes just over the bound,
    not one that hangs once and then answers at once; and a bound on a re-sync
    read whose expiry falls back to `null` must have that `null` checked for
    what the client then acts on (Restructure's expired re-read left the
    pre-restructure chapter list armed for a second merge; the analysis-stream
    refusal re-read left a `running` snapshot the server had denied), because
    the expiry path skips the hydrate the success path ran.

61. **A timing threshold calibrated on a dev box that falls inside the CI
    runner's normal range** — PR #3951 pass 2 (#3917): C3 told a slow host
    from a slow query by a "fast control" line of 5 s, set with only a local
    figure (~0.45 s) to compare against. Green Windows CI runs of the same
    query took 1.5-6 s, so on CI the control could land on the slow side
    and a real 16 s census regression would pass green (observed in a local
    run with the slow side forced, not on CI), while failing on the
    author's box. The discriminator's verdict on a real defect was decided by
    runner load, not by the defect. Checkable: for every absolute time
    threshold a test or guard uses to classify a result, find the figures from
    the leg that enforces it (recent green CI runs, a `t.diagnostic` line)
    and confirm the threshold sits clear of their spread; if it was only
    measured locally, force the "slow" side (set the threshold to 0) with the
    defect injected and see whether the guard still fails, or compare against a
    same-run reference over an absolute line. A bare ratio is not enough when
    the healthy ratio itself sits near the bound (C3's measured 1821ms vs
    607ms is ~3.0 against a bound of 3). An excess over the reference
    (`t - k x reference > margin`) only helps if the slowdown is uniform
    across spawns; C3's CI spread (full query 1.7-8.4s against a 350-750ms
    control, healthy excess up to +6.2s) showed it is query-specific, so
    the excess false-reds too. C3 shipped gating on the production
    contract's own bound instead (#4005, PR #4012): when the reference does
    not track the slowdown, gate on the absolute bound the code under test
    already enforces.

65. **A fixture timestamp taken before harness setup, compared against a
    timestamp the code under test takes at spawn** — PR #4012 pass 1 (#4005):
    `T = Date.now() + 100` was captured before the harness wrote its fixture
    files and spawned the step, then compared (`live.startedAt >= spawnedAt`)
    against the `spawnedAt` that `runStepProcess` stamps at spawn. On an idle
    box setup took a few ms and the margin held; once setup plus spawn passed
    the constant the root read as recycled and nothing was swept (reproduced
    with a busy-wait, never seen on CI). The CI failure (#4005) was the
    sibling `now + 50` test, where NEW was filtered out as predating
    `spawnedAt`. The `T` test sits just above it (a different spelling, so a
    grep for the reported spelling missed one of them). Checkable: for every fixture time offset by a
    small constant that must postdate (or predate) a timestamp the code takes
    itself, add a 200 ms busy-wait to the harness setup and rerun; a test
    that now fails only because of the delay has the race. Fix by stamping
    from a time taken after the spawn (`const p = h.run(); afterSpawn =
    Date.now(); await p;`, rows built lazily from it), not at callback time,
    which would stop distinguishing a spawn-time bound from a kill-time one.
    Precondition: stamping `afterSpawn` right after `h.run()` is only
    correct because `runStepProcess` takes `spawnedAt` and spawns
    synchronously before its first `await` (`scripts/verify-cache.mjs`
    :1793-1794, first await at :1909); an await ahead of the spawn would
    break it, so check for one.

66. **Copies merged into one shared module, their drift test retired, and
    nothing left that goes red on an edit to the shared lines** — PR #4011
    pass 1 (#3685): the per-guard copies of a tokenizer were byte-identical
    by test, and that drift test was the only thing that went red when a
    copied line changed. Unifying them deleted the test and left the shared
    module's lines deletable with every suite green; pass 3 found three more
    survivors (a family swap, a dropped bound, a comment scan starting one
    character early). Checkable: when copies are merged and their drift test
    retired, delete each branch of the shared version in turn (and swap each
    sibling-family call) and confirm a direct test goes red; add the case
    for any that survives.

67. **A merge that unions some fields and drops the field recording a user's
    decision, reached through a guard a change then narrows** — PR #4006 pass
    2 (#3965, `dedupePriorCastByName`): the same-name collapse kept the best
    row and unioned `aliases`, but dropped every other field of the losing
    row, `notLinkedTo` included. On `main` any cross-book decline blocked the
    collapse outright, so a decline never reached the merge; scoping the gate
    to the current book sent those groups into the merge, which erased a
    decline held only by the row that lost rank, and the link the user
    refused landed on the next run. Checkable: for every merge or collapse
    that keeps one of N rows, list each field of the dropped rows and mark the
    ones that record a user decision (not-the-same-person edges, locks,
    overrides, dismissals); each must be unioned or carried, not silently
    discarded. Then, for any change that narrows a guard in front of such a
    path, ask which inputs the old guard kept out of it, and run those inputs
    through the real jobs and the real downstream consumer (here the linker),
    not the merge function alone.

68. **Ids captured when a job starts, acted on later without re-checking each
    still qualifies** — PR #4001 pass 3 (#3919): a profile-change preview
    stored `remainingChapterIds` when it started; Approve enqueued and logged
    them as they were, so a chapter excluded in between was regenerated into a
    no-op, and a preview whose chapter was excluded elsewhere never fanned out
    and said nothing. Checkable: for any list of ids stored in state, a queue
    entry or a closure, find where it is read back and ask what can change the
    qualifying predicate (excluded, deleted, moved, renamed) in between; each
    such path must either re-filter at the point of use or drop the id where
    the change happens, and a test should flip the predicate between capture
    and use. (Numbered 68: #4006 and #4011 each held a pending 66, so 68 is taken;
    renumber on merge if the order changes.)

69. **A per-job cleanup keyed on a value its sibling jobs share** — PR #4001
    pass 4 (#3919): a profile-change preview cancelled itself when "its"
    queue entry finished without a review completion, but the check matched
    on `bookId` + `chapterId`, which every queue entry for that chapter
    shares; an ordinary regen of the same chapter, ahead of the preview's
    own entry, cancelled a preview that had not run yet. Checkable: for any
    cleanup, cancel or timeout that fires when a job ends, name the key it
    matches on and list the other jobs that can carry the same key (same
    chapter, book, character, id after a reissue); the check must key on the
    job's own identity (its entry id, or a field only it carries), and a test
    should finish a sibling job first and assert the cleanup does not fire.
    Entry 55 (an id reissued after a delete) is the nearest. (Numbered 69:
    66-68 are taken or reserved by open PRs; renumber on merge if the order
    changes.)

70. **A degenerate input dismissed as "not a decision" without tracing who
    writes it** — PR #4006 pass 2 (#3965, `groupHasNotLinkedEdge`): a row's
    own self-naming `notLinkedTo` edge was ignored as "not a decision between
    two rows". One writer does put a decision there: the seed's name bridge
    copies reject-orphan's same-book edge onto the re-minted orphan, so the
    self-edge is the surviving record of a rejected pair, and ignoring it
    fused the pair and deleted the rejection from both records. Checkable:
    before calling a self-reference, empty value or no-op shape harmless,
    list every writer of that field and read what each puts there; if one
    writes a real decision in that shape, the shape needs a test through the
    real jobs, not a comment saying it cannot matter.

75. **A repair scheduled rather than applied, while the lock protecting the stale
    state is released** — PR #4008 pass 4 (#3967): when a Restructure's
    re-read expired or its remap was skipped, the fix was a mark that queues
    Layout's full read. But `applyResponse` returned, and each handler's
    `finally` lowered the edit lock, while the sentences still held the old
    chapter ids; an edit in the window saved the whole stale list over the
    route's rewrite, and the scheduled read is slowest in exactly the
    condition that called for it (a stall). Checkable: for every "mark it and
    let a later read repair it", ask what guards the state between the mark and
    the repair, and whether that guard is released before the repair lands. A
    repair that is only scheduled keeps the lock up until it lands (and comes
    down on its landing, on its failure, and on leaving the book), or applies
    the repair itself. Then drive the window: make an edit after the lock would
    have come down and assert what reaches disk.

76. **A per-book mark placed inside a cross-book slice-write guard** — PR #4008
    pass 3 (#3967): Restructure's `markNeedsFullRead` sat inside the
    `activeBookId === bookId` check that exists to stop a late result being
    written into another book's slices. The mark is per book and writes no
    slice, so it was dropped exactly when the user left the book, and
    reopening then read revisions only and showed the pre-restructure list
    (a second merge of the same ids swallowed the next chapter). The same
    mark was also missing when a hydrate landed mid-request and the remap was
    skipped. Checkable: for every guard that exists to stop a cross-book slice
    write, list what else is inside it; anything keyed by book id that writes
    no slice (a mark, a flag, a cache entry) belongs outside it. Then drive
    the guard's false branch (leave the book before the read settles, once
    with a hang and once with a prompt answer) and assert the mark.

77. **A repair keyed on the immediate neighbour's marker, which moves a node
    without its dependents** — PR #4007 pass 4 (#3992): a row stranded on a
    declined voice was moved onto its source's new uuid by checking only the
    source's "declined" marker, and the move took that row and its same-book
    siblings but not the rows that follow it. The row below it, one hop
    further, had a source that held the new uuid but carried no marker (it was
    a follower, not a decliner), so the next hop's check no longer saw why it
    had to move and its design overwrote the earlier book. Checkable: for every
    repair that moves a node on the strength of a marker on its direct
    neighbour, ask what depends on the node and whether the dependents move
    with it, and what the dependents' own check sees afterwards (the marker is
    on the neighbour, not on them). Then build a chain one longer than the
    case the fix was written for and drive the repair from its middle.

78. **A recursive resolver that re-wraps an inner result and overwrites the
    field the inner level set** — PR #4007 pass 6 (#3992): a walker that
    resolved a link source recursively returned `{ ...above, forkUuid: uuid }`
    at every level, so the outer level replaced the `forkUuid` the inner level
    had already set with its own, and the fork then named the wrong uuid and a
    guard comparing against that same value passed. Checkable: for every
    recursive function that decorates the result of its own recursive call,
    ask which fields the inner call may already have set and whether the outer
    spread overwrites them; then drive a case one level deeper than the one
    the fix was written for.

79. **Recursion that starts a fresh visited set at each level, bypassing the
    loop's cycle guard** — PR #4007 pass 6 (#3992): two functions called each
    other, and each call began with a new `visited` set, so the "a visited set
    makes a link cycle terminate" promise held for one function and not for the
    pair; a cycle where each row declined the other's uuid read the library
    without end while holding the book busy. Checkable: for every cycle guard,
    find every function that can re-enter the guarded walk and confirm they
    share one set; then build the smallest cycle (two rows pointing at each
    other) and see that the call returns.

80. **A set narrowed for one consumer still feeds a second consumer** — PR
    #4007 pass 7 (#3992): the followers of a fork were narrowed from a
    transitive walk to direct links so that fewer rows would MOVE with it, but
    the same set also decided who counts as an outsider holding the voice, so
    a row two hops below read as an outsider and the already-forked row forked
    again, dropping its variants. Checkable: when a set shrinks, list every
    reader of it, not only the one the change was made for, and for each
    reader ask what the excluded members now look like.

81. **A fact recorded from the row's state when it was written, where another
    path into that state breaks the writer's assumption** — PR #4007 pass 8
    (#3992): the decline route recorded the row's current uuid as "the voice it
    declined" on the premise that a linked row shares its source's uuid, but
    `link-prior` re-links a row without moving its uuid, so a row that had
    already forked and was linked back recorded its OWN uuid. The fork decision
    then read that list as evidence, forked the row again and dropped its
    variants. Checkable: for every recorded fact a later decision trusts, list
    every path that produces the precondition the writer assumes, and confirm
    each one establishes it. Do NOT answer it by swapping the record for a live
    check of a proxy: that is entry 82.

82. **A record of a past event replaced by a live check keyed on a proxy for
    the protected thing** — PR #4007 pass 9 (#3992): to stop trusting the
    recorded declined uuid (entry 81), the fork was made to ask whether the
    declined BOOK still holds the row's voice. The protected thing was the
    earlier VOICE; the book was only where it lived at decline time. Once that
    book forked away, was deleted or re-imported, the check answered "no" and
    the decliner's design overwrote the voice another book still held. The
    owner's resolution moved the decision to the moment the fact is true:
    "Don't reuse" separates the row at once, so nothing later has to infer what
    the user declined. Checkable: for every record a change stops reading, list
    what can move the proxy the new check reads (fork, delete, re-import,
    rename) and test each move; better, establish the invariant at the event
    instead of reconstructing it afterwards.

83. **An inclusion set computed by a graph walk that can contain the very
    party the operation excludes** — PR #4007 pass 10 (#3992): "Don't reuse"
    moved the decliner together with its FOLLOWERS, the rows whose link chain
    leads down to it. Confirm's auto-match links an earlier book to a later one
    too, so a cycle through the declined book made that book's own row a
    follower: the decline left the decliner on the declined voice, and a later
    design moved the declined book's row onto the decliner's new voice. The walk
    was correct as a walk; nothing told it which node the operation is defined
    against. Checkable: for every set a walk builds and an operation then acts
    on, name the parties the operation must never touch (the declined book, the
    source of a copy, the row being excluded) and test a cycle and a back-edge
    that reach each of them. The fix belongs in the walk (that node cuts the
    chain), not in a filter afterwards, so what lies past it is not reached
    either.

84. **A read-back of a fan-out writer's result, where the writer's scope
    filter can exclude the caller's own record** — PR #4007 pass 11 (#3992,
    P11-1): the series mint stamped a uuid through
    `forEachMatchingCastCharacter`, then read the designing row back to learn
    the uuid it landed on. The walk skips every book whose cast is not
    confirmed, the designing book included (a design from the Confirm screen),
    so the read-back was absent, was read as "the character is gone", and the
    design failed after the walk had already re-keyed other books. Checkable:
    for every read-back of a fan-out writer's result, list the writer's
    filters (confirmed, standalone, series match, unreadable, moved) and test
    the caller's own record outside each one; never read an absent value as
    "gone" after siblings were written.

85. **A "re-read at commit" rule written for one writer that accepts every
    writer's change** — PR #4007 pass 11 (#3992, P11-5): the staged-design
    landing read the row's CURRENT key so a "Don't reuse" made mid-render sent
    the design to the row's new voice. A link-prior made mid-render also
    changes that key, to the earlier book's, and the landing followed it there:
    the earlier book's variant was overwritten with a take anchored on another
    base. Checkable: list every writer of the field the commit re-reads, and
    for each ask whether the commit may follow that writer's change; a rule
    meant for one writer has to say how it recognises that writer's change
    (here: the in-flight design's key moves only with a separation of the row,
    and anything else discards the render).

86. **An age guard on a file created by a copy, where the copy keeps its
    source's mtime** — PR #4070 pass 2 (#4037): the startup sweep deleted
    files older than an hour by `mtimeMs`, and the mint created its temp
    copies, backups and copied variant families with `copyFile`/`copyFileSync`.
    On Windows a copy keeps the source's last-write time (measured: a copy of
    a 3-day-old file reads 4320 minutes old by `mtimeMs` and 0.0 by
    `birthtimeMs`), so a file made a moment ago read old and the guard that was
    meant to spare a second server mid-mint would delete it. The test planted its
    "fresh" file with the current mtime, so it could not see this. Checkable:
    for every age guard, find how the file it reads was created; if by a copy,
    ask whether the creator stamps the time itself (`utimes`), and require a
    test whose source file is old. Fix at the creator, so every reader of the
    mtime benefits, not in the one reader.

87. **A client mirror of a conditional server step, inferred from a field that
    carries the after-step value in both outcomes** — PR #4069 (#4067): the
    decline route separates a row only when it shares its voice, but replies
    with `voiceUuid` either way, and the client forked its local copy (rename,
    variant drop) whenever the reply named a uuid, so a decline that moved
    nothing dropped the row's emotion variants. The design stream repeated the
    shape: it reads `undefined -> uuid` as a first mint, yet the server's
    `mustSeparateOnDesign` also separates a no-uuid row carrying a decline
    marker. Checkable: for every client mirror of a server step that runs only
    under a condition, find the server's own outcome flag (`separated`) and
    confirm the mirror keys on it; where the only signal is a value present in
    both outcomes, list the server's separating conditions and test each one's
    starting state against the mirror's inference.

88. **A pre-check moved later must land before the side effects it guarded, not
    onto a check that sits past them** — PR #4077 pass 1 (#4074): the clone
    gate of a declined row's design ran before the design's uuid step, so it
    counted a clone on the voice the row was leaving. The first fix deferred it
    to `applyOverrideToCastFiles`, the write-time check that knows the new uuid.
    That check runs after `landStagedDesign` has moved the files onto the key,
    stamped a new base `rev` and given rows a qwen slot, so a refused design was
    half-saved while the route said "the design was not persisted"; a redesign
    destroyed the prior base and staled every follower's variants, and the bulk
    run's freshness skip read the leftover slot as already designed. It is the
    guard-shaped sibling of 37. Checkable: when a diff moves a refusal later,
    list every write between the old and new position and what is left on disk
    when the refusal fires; the refusal belongs after the step that supplies
    what it needs and before the first of those writes, ideally under the lock
    the landing already holds. Test by asserting on disk after a refusal: no new
    file, an existing file's bytes and `rev` unchanged, no slot, no staged
    leftovers; then a follow-up run that must not read the refusal as done.

89. **A refusal in the first matcher that the fallback matcher does not
    mirror** — PR #4023 passes 1-3 (#3954; the shape plan 291 / #4031
    removed by making `matchFreshToPrior` the only matcher):
    `remapFreshToPriorIds`, the first matcher, refuses a join, and
    `mergeCore`'s name fallback then makes the same join anyway. Three times:
    F3 (the tolerant twin-decline), P3-1 (a degraded history read skipped the
    remap while mergeCore kept the fresh id) and P3-2 (N2's "neither join"
    refusal for a row another fresh id's history adopts). Each time a unit
    test at the first matcher passed while the end-to-end outcome was the join
    it refused. Checkable: for every refusal (`continue` / `return undefined`)
    a change adds to a matcher with a fallback downstream, find the
    fallback's own gate for the same pair and prove it refuses too, with a
    test through the real jobs asserting the end state (cast ids, history),
    not the first matcher's return value. Use a fixture without the field that
    masks the defect (P3-2's `voiceId` carried the voice across the id
    change). A second place that compares a fresh row with a prior one is
    itself the finding. `single-matcher.guard.test.ts` catches one only in
    its seven listed files, or in a file that itself reads the prior through
    the jobs' three readers; a comparator in a new file, or in one its caller
    feeds the prior rows to, passes it, so look for that by reading.

90. **A send-only-what-changed delta taken against a base that the same job's
    earlier write already moved** — PR #4103 pass 4 (P4-1, #4031): the main
    job's terminal ledger write sent `ledgerDelta(ledgerBeforePersist,
    addedOnce)`. The persist itself had just written the bucket's entry as
    `run-owned`, so the terminal `added-once` equalled the job's pre-persist
    copy and was never sent, while `clearLedger` in the same op deleted the
    `run-owned` entry: the row lost its R4 mark and the next run re-minted its
    decision. Its twin is a send-everything write that re-adds what a route
    deleted mid-run (R54: the persist wrote back a bucket decision the merge
    route had deleted). Checkable: for every delta or full write, name its
    base and list every write to the same file since that base was taken,
    including the job's own and the routes it races; an entry this write
    produced is always sent, and one it only carried is sent only if changed.
    Test with an entry whose new value equals the stale base after an earlier
    write moved the file, then assert on the file, not the job's copy.

91. **A "matches some past version" test that ignores order, so a revert to an
    older value reads as "behind"** — PR #4106 pass 1 (#4105): a live page whose
    row body equalled any older `origin/main` version of it was exempted as
    "merely behind main". The history is ordered, though, and a body main went
    back to (v1 -> v2 -> v1 against a live v2) matches an older version too;
    the exemption silently turned a main-side revert into an advisory. Pass 2
    found the same blindness one level up: "is this branch behind" was inferred
    from the same history walk (does the tracked body match some older version)
    rather than read from where the branch diverged, so a revert and a page two
    versions behind both slipped past it. Checkable: for every "equals one of
    the past values" predicate, write the A -> B -> A sequence and the
    A -> B -> C sequence and ask which side each one lands on; where the
    question is really about a divergence point (behind, stale, already
    merged), compute it from the point (`merge-base`) rather than from a
    membership test over the history.
    (Numbered 91: open PR #4103 holds 89 and 90; renumber on merge if the order
    changes.)

92. **A completeness fix that records or prints "everything", sweeping in a
    field the module's own contract says is never persisted or logged** — PR
    #4389 pass 3 (#2254): pass 2 asked the runner's re-capture refusal to cover
    every knob that changes a capture, and the fix put the resolved custom
    analyzer payload into the saved settings (so into every `capture-ch<id>.json`)
    and printed each differing leaf with its saved and current values. The
    payload can hold `{ api_key: "sk-..." }`, and
    `analyzer/runner/extra-params.ts` states callers never log a payload and
    never write one to an analyzer file; the wiki and plan 284 repeat it. The
    same sweep flattened `{options:{top_k:5}}` and `{"options.top_k":5}` to one
    leaf set, so two different requests compared equal. Checkable: for every
    change that widens what a record, log line, error message or diff output
    includes ("every X", "all knobs", "the whole settings object"), grep the
    owning module for a never-log / never-persist / redact statement about
    anything the widening now reaches, and read the outputs (files and refusal
    text), not the comparison. Where a value must be compared but not shown,
    require a digest of a canonical form that keeps structure, and a message
    that names the key without its value. Test with a unique sentinel seeded
    into the sensitive field, asserting it appears in no file under the output
    directory and in no log, stdout or stderr line.
    (Numbered 92 after #4103's 89-90 and #4106's 91; both merged, so no renumber.)

93. **A test depends on a path outside its step's globs, so CI skips the guard
    on the one diff it guards** - PR #4437 pass 2 (#4380):
    `check-audit.test.mjs` read `server/package.json` as text to pin the server
    audit script's `--omit-dev`, but `test:hooks` selects on its `globs` plus
    `extraFiles` only (no import graph: `ci-scope.mjs:54` is
    `shared || stepTouchedByDiff(step, files)`, and `stepTouchedByDiff` checks
    only `globs`, `extraFiles` and the server lockfile) and the file was in
    neither. A PR changing only that file skipped both `test:hooks` legs, and
    the only audit step it did run could not see the flip (#1847, the
    runtime-read trap). Pass 3 added that the same reach goes beyond a
    `readFileSync` in the test: `audit-waivers.json` is reached through
    `loadWaivers()`'s default path and through `existsSync`, and the four
    existing `extraFiles` entries for `launch.mjs`, `install-qwen3.mjs`,
    `pip-constraints.mjs` and `pinokio.js` exist only because an import from
    outside the globs is not followed either. Checkable: for every path a test
    depends on that is not under its step's globs, whether the test reads it
    (`readFileSync`, `existsSync`, `git ls-files`/`git show`), the code under
    test reaches it through a default path, or the test imports it from outside
    the globs, run `node scripts/ci-scope.mjs --files=<that path>` and confirm
    the test's step reports true, and add the path to its `extraFiles` with a
    pipeline case if not. For every pinned script, confirm the pins cover every
    link from the entry point the workflow and `verify-cache` invoke down to
    the flag that matters (this PR needed both the root `audit:server` pin and
    the `server/package.json` `--omit-dev` pin; pinning only one lets a change
    to the other through).
    (Numbered 93 after #4389's 92, which is already on main; no renumber.)

94. **A precondition stated as an env var to leave unset, which the launcher
    re-injects from saved settings** - PR #4436 pass 3 (#4164): an on-box row
    said "leave `COQUI_DEVICE` UNSET" so that only residency could constrain
    the op. `COQUI_DEVICE` is the restart-sidecar knob `tts.coqui.device`
    (`config/registry.ts`), the resolver ranks Node's env, then a saved
    override, then the default (`config/resolver.ts`), and `buildSidecarEnv`
    (`tts/spawn-sidecar.ts`) writes every non-default knob into the sidecar's
    env on each spawn. A box with a saved Coqui device therefore got the pin
    anyway: the bullet passed on a build that ignores residency, and its
    "unpinned" control failed on a fixed one. The same hole covered
    `ASR_DEVICE`, `SPK_DEVICE` and both idle TTLs. Checkable: for every
    acceptance step or runbook line that says "set X" or "leave X unset" for an
    env var, look X up in `config/registry.ts`; if it has an `env:` key, the
    step must name how to set it through Node (shell export before Node
    starts, or the Settings knob) and that a saved override counts as set.
    Test by following the step on a box with a saved override and reading the
    sidecar's real environment, not the shell's.
    (Numbered 94 after #4437's 93, which is already on main; no other open PR
    holds a number.)

95. **A self-exclusion justified by "our own target protects our siblings",
    where each sibling computed its target from a different snapshot** — PR
    #4497 pass 1 (#4445): the generation-path tier reconciles skipped the
    busy check for the run's own book because the book's tier target
    (`ctx.keep` / `keepForRunStart`) "covers its own chapters". But the
    target is computed per chapter POST, so after a mid-run tier change a
    sibling chapter's target differs from the caller's: the caller's target
    said `keep17:false` while a same-book sibling still rendered on the 1.7B,
    and the reconcile unloaded it. Checkable: for every exclusion of the form
    "own work is protected by our own set/target/keep", ask whether each
    member of "own work" computed that target from the same snapshot as the
    caller (same call, same tick) or from its own earlier one; if the latter,
    the exclusion needs a guard reading the live state (here
    `keepQualityResident`), and a test should change the input between two
    siblings' computations and assert the stale one cannot evict.
    (Numbered 95 after #4436's 94; no other open PR holds a number.)

96. **A replay guard that proves one side effect's input is unchanged, used to
    gate a second, non-idempotent side effect whose input it never
    fingerprinted** — PR #4975 pass 2 (#3506): the restructure edits journal's
    replay is gated by a sha of `manuscript-edits.json`, which proves the edits
    are the bytes the sentence remap was computed from, so re-applying that
    remap is safe. The PR added a second effect to the same replay, the
    analysis-cache chapter-key remap, whose input (the cache) the sha never
    covered and which is not idempotent. The journal's clear is best-effort, so
    a leftover after an EBUSY unlink replayed whenever the rewrite left the
    edits byte-identical (no sentences, or sentences only in chapters whose id
    did not change), and remapped a cache the route had already remapped:
    reorder `[3,1,2]` left old Two's cast on new chapter 1. Checkable: for
    every replay, retry or recovery path, list each side effect it performs,
    and for each name the evidence that proves THAT effect's input is still
    its pre-state; an effect gated only by another effect's evidence needs its
    own (here a journal nonce stamped into the cache in the same write as the
    remap, which the replay checks). Test by leaving the replay's trigger
    behind after the effect already ran (fail the clear) on an input the
    shared guard cannot tell apart, then replay, and assert the second effect
    did not run again. The evidence must also survive a reset of the store it
    lives in (entry 1 applied to a stamp): pass 3 found that a cache the route
    never stamped (left absent) or one cleared and recreated since carries no
    nonce either, so "no stamp" read as "the effect never ran" and the replay
    remapped records a later run wrote on the new ids. For each stamp, list
    every path that clears, recreates or first-writes its store, and show that
    none can run between the effect and the replay (here: an analysis run
    consumes the pending journal before it registers). Test each such reset
    between the effect and the replay.
    (Numbered 96 after #4497's 95, which is already on main; no other open PR
    holds a number.)

97. **A version gate written against the version current at branch time, kept
    by a catch-up merge after a newer, unreleased version landed on main** —
    PR #5575 pass 1 (#5512): the dropcap join was gated `extractorVersion >=
    2` while 2 was the current version. #5572 then added version 3 (unreleased)
    on main, the catch-up merge kept `>= 2`, and the change rewrote version 2,
    which v1.16.0 shipped and which pins every book imported on it (a re-read
    at the stamp dropped a paragraph beneath saved sentences). The suite stayed
    green because the version-2 parity pin's only dropcap was inline, a shape
    the change leaves alone. Checkable: after any merge from main, re-read
    every gate the PR adds against `MANUSCRIPT_EXTRACTOR_VERSION` on main and
    against the last tag's value; a gate at or below the last released version
    changes a pinned output. Test by pinning the shipped versions on the exact
    shapes the change touches, with literals recorded from main, and make the
    gate slide back to the lower version to see the pin go red.

98. **A reserve taken out of one budget that a later sizing step spends
    again** — PR #5881 pass 2 (#5860): the stage-1 trim set
    `STAGE1_CLOUD_RETRY_REPLAY_TOKENS` aside in the cast-list budget only.
    The section sizing then ran against `perRequestInputCap`, which on an
    endpoint with a saved TPM IS the TPM, so the body grew into the reserve and
    the schema-failure retry (first reply replayed) re-acquired at 16259
    against 16000 and dropped the chapter. The tests held the body at the
    2000-char floor, the one length where the section cannot grow. Checkable:
    for every reserve a change introduces, list each later step that sizes
    from the same ceiling (a resolver, a splitter, a second trim) and confirm
    it sees the ceiling net of that reserve. Test by driving the real resolver
    and splitter on a body well past the floor and asserting the worst
    downstream request (the retry, not only attempt 1) clears the real guard.

99. **An opt-out made by clearing one field, undone when a fix starts reading
    a sibling field the opt-out never cleared** — PR #5881 pass 3 (#5860):
    `chapterChunkBudget` opts out of the per-request cap with
    `{ ...capacity, perRequestInputCap: undefined }`. The pass-2 fix then made
    the section sizing derive a limit from `tpmLimit - reserve` when no cap
    existed, and the spread had kept `tpmLimit`. Script review, annotate-emotion
    and instruct-annotation chunked 8 times smaller on an endpoint with a saved
    TPM (en 16000 to 2000 chars at 8000), and the non-story guard shrank too.
    The test that names the invariant stayed green because its capacity fixture
    was hand-built without `tpmLimit`, a field the real producer now emits.
    Checkable: for every opt-out written as "clear field X", grep what else
    derives the same limit (a sibling field, a default) and confirm the opt-out
    still holds after the change; and diff a hand-built test fixture's keys
    against what the real producer returns. Test by pinning the opt-out caller
    with the producer's real output at several values of the sibling field, with
    literals recorded from main.

100. **A regression test seeded with a fixed host resource (a port, a path, an
    id) whose seeded attempt isn't retried or skipped** — PR #5977 pass 2
    (#5974): the fix for a Windows excluded-port flake seeded
    `listenSilentlyPair` with 65535, whose first bind sat outside the retry. On
    a host where 65535 is inside a reserved range, or held by a live loopback
    connection (65535 is the top of Windows' dynamic range), the test failed at
    once with EADDRINUSE/EACCES and never reached the branch it exists to test.
    A test written to close an environment flake brought one back, and with a
    reserved range it fails every run on that host, not now and then.
    Checkable: for every fixed resource a test seeds, list what else on the host
    can hold it, and confirm the test skips in that case rather than failing.
    Test by holding the resource from a separate process and expecting
    "skipped", then, with the resource free again, mutating the code under test
    back to the defect and expecting the case to still go red for its own
    reason (a holder still running would turn the mutant into a skip).

101. **An identity read out of a storage name, although the name can belong to
    another owner** (PR #6431, #6456: `qwen-<uuid>` also names a My voices
    entry).

102. **An exemption written for one caller of a shared writer that also applies
    to its other callers** (PR #6431: a design's "rewrite a My voice row" also
    ran for the drawer's Save).

103. **A unit cut into pieces, while later steps still treat each piece as a
    whole unit** (PR #6583, #6493: once a tag inside a spoken line was cut out,
    an outer tag named only one half, turn-taking counted two turns, and an
    earlier tag reached past the line's own). Checkable: list every consumer
    that counts, names or walks the units, and give each a cut one.

104. **A mark computed from several inputs, where the fix refreshes one and the
    test asserts only that one** (PR #6732, #6724: the "regenerate" caption ORs
    render-map diffs with a change-log time check; the maps were re-read after a
    generation, the render time was not, and the caption stayed). Checkable: list
    every operand of the displayed condition, and assert what the view shows.
105. **A loose grouping rule that was harmless while the screen only listed, and
    writes once a new default offers and ticks the group** (PR #6738, #6604:
    the re-voice window merged two characters on an equal link id, a pre-ticked
    "fill in the missing voice" then gave one person's voice to another).
    Checkable: when a change starts to write by a group, run the pairs the user
    keeps apart, and the pairs with only a weak tie, through that write.

106. **A time limit answered by its timer alone, so an answer that came during a hold-up reads as "none"** (PR #6833, #6509:
     four port probes). Checkable: hold the loop past the limit with a real answer waiting, and expect that answer.

107. **A sweep or guard keyed on class names, while the same colour is also set
    by an inline style, on a child element, or as a faint fill over something
    that is not the page** (PR #6826, #6806: white on inline peach and a cream
    play icon passed both). Checkable: search the colour's hex and every fill
    fraction, and measure what is drawn.

108. **A browser test that seeds a store slice before the page's own read
    replaces that slice** (PR #6826: the log entry was wiped by the book read,
    green in CI only through retries). Checkable: slow the page's timers and
    run it without retries; wait for the read before the dispatch.

109. **Something that opens in the middle of a gesture, in the path of that
    gesture, while the tests set the end state by script** (PR #7070, #7051:
    the name list opened under a selection still being dragged, and the drag ran
    into it). Checkable: make the gesture with real pointer moves, in each
    direction and at hand speed, and compare the result with `main`.

### Keeping the catalogue current

A catalogue written once is a snapshot that decays, and the next new shape
gets transmitted nowhere — which is the problem this file exists to solve.
So it gets an explicit trigger and owner rather than good intentions:
**when a gate round surfaces a defect shape the catalogue above does not
already name, appending it here is part of that round's fix work**, in the
same PR, on the same footing as any other chore the work made owed. This is
a living file with a maintenance rule, not an appendix.

## The finding contract

**Per finding, require all three:**
- a **severity**;
- a **`file:line`**;
- a **concrete failure scenario** — specific inputs or state that produce a
  specific wrong output. "This could be fragile" is not a finding; show the
  break, don't gesture at a risk.

**Split correctness bugs from cleanup nits — mandatory, not a nicety.**
Every finding is labeled one or the other. This split is what the re-review
trigger in [`findings-triage.md`](findings-triage.md) reads: ≥1 actual
correctness bug re-triggers a review once fixed and pushed; a pass with only
cleanup-only findings, or none, does not.

**"Found nothing" is a valid, expected outcome.** A reviewer that believes it
must produce findings to justify its own dispatch will manufacture them. A
manufactured finding costs a needless re-review round and erodes trust in
every report after it.

## Post your own findings before returning

**Write that body file to the OS temp directory, NEVER inside the repository.**
A scratch file in the worktree dirties `git status --porcelain`, and the
dispatching session treats any delta as a gate failure — so a clean review
would be reported as a failed one, *after* you had already posted it. Use
`$env:TEMP` / `$TMPDIR` (Node: `os.tmpdir()`), and delete it when done.

Post one comment on the PR with `gh pr comment <number> --body-file <file>`
BEFORE returning your report. Do not hand it to the dispatching session to
publish — nothing would compare what it posts against what you found.

**The PR number and head SHA come from the dispatch prompt.** Do not infer
them: `gh pr view` on the wrong branch, or in a worktree whose HEAD moved,
posts a review onto someone else's PR. If the prompt did not give you both,
stop and say so rather than guessing — a review comment on the wrong PR cannot
be quietly withdrawn.

Heading: `## PR review — pass N (head <sha>, depth <level>)`. The head SHA is
required; without it the comment is uninterpretable once the branch moves.

If you found nothing, post anyway with `### ✅ No findings`. A record that
cannot distinguish "reviewed and clean" from "never reviewed" is not a record.

**Modify no tracked file.** Posting a comment is not a modification; editing,
committing, or staging anything is. The dispatching session compares
`git rev-parse HEAD` and `git status --porcelain` before and after this pass,
and any delta is reported as a gate failure.
