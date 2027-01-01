---
status: stable
shipped: 2026-06-05
owner: null
---

# Analysis-time cross-book reuse linking (durable continuity)

> Status: **Facet A shipped 2026-05-30** (auto-link at analysis + the `srv-14`
> denormalisation it builds on); **Facet B shipped 2026-06-05** (`srv-13` —
> reparse preservation + the adjacent continuity holes a full-surface sweep
> turned up). See Ship notes.
> Key files (target): `server/src/routes/analysis.ts`, `server/src/routes/book-state.ts` (reparse), `server/src/workspace/series-cast-scan.ts`, `server/src/routes/voice-match.ts`, `server/src/routes/cast-link-prior.ts`, `src/store/cast-slice.ts`
> URL surface: indirect — `#/books/<id>/cast` (the Reused badge + merge picker) after analysis / reparse
> OpenAPI ops: none (no new wire fields — `matchedFrom` / `voiceId` / `voiceState` already exist)

## Context / why this exists

A "reused" character carries `matchedFrom` (which prior book/character it continues),
a unified `voiceId`, and `voiceState:'reused'` — that's what drives the Reused
badge, the shared designed voice, and the merge-picker "already linked"
suppression. Two gaps make those links fragile, surfaced 2026-05-28 while
fixing a 7-book series whose principal cast mostly had **no** `matchedFrom`:

1. **Auto-reuse never runs at analysis.** Voice-match is **client-side and
   confirm-stage-only** — a `useEffect` in `src/components/layout.tsx` (~655-677)
   calls `api.matchVoices` → `castActions.applyVoiceMatches`
   (`src/store/cast-slice.ts:286-305`) once per (confirm stage, bookId). A
   character that never passes through a fresh confirm page (already-confirmed
   books; links wiped by a reparse) never gets `matchedFrom`.
2. **Reparse drops continuity.** The reparse handler **deletes `cast.json`**
   (`server/src/routes/book-state.ts:722-723`) so the cast view re-matches
   against the fresh chapter list — but nothing carries the prior `matchedFrom`
   / `voiceId` / `voiceState` / `aliases` forward. Plan 27 keeps the
   `voice_reuse` *change-log event*, but the `cast.json` that made it real is
   gone.

This session shipped the persistence fix for **new** links (PR #301) and
back-filled **existing** data with one-time scripts (`scripts/repair-series-reuse.mjs`,
`scripts/repair-sample-cache-scope.mjs`, PR #302) — but a reparse of any book
would silently evaporate that back-fill. This plan is the durable fix.

## Benefit / rationale

- **User:** continuity (Reused badge, shared designed voice, no duplicate in
  the merge picker) is established automatically when a later series book is
  analysed, and **survives a re-analysis** — no manual per-character linking,
  no re-running the repair script after every reparse.
- **Technical:** moves the reuse-link decision server-side (authoritative,
  not dependent on the frontend reaching a confirm page), reusing the existing
  matchers instead of the client-only path.
- **Architectural:** makes `matchedFrom` a durable cast field across the
  analyse → reparse lifecycle, same as user-tuned/locked voices already are.

## Approach (two facets)

### Facet A — establish links server-side at analysis

After Phase 0b finalises `stage1.characters` (`server/src/routes/analysis.ts`
~2157-2335, around `buildInterimCast` + `dropEvidencelessCast`), match each new
character against prior **same-series** books and stamp `matchedFrom` + unify
`voiceId` (+ `voiceState:'reused'` unless tuned/locked) + union aliases.
**Reuse existing primitives — do not reinvent matching:**

- `server/src/workspace/series-cast-scan.ts:scanSeriesCharactersForBookId(bookId)`
  — prior-book confirmed cast (already used for the Phase-0a chapter prompt).
- `server/src/routes/voice-match.ts` matchers — `exactNameOverlap()` (~106),
  `tokenOverlap()` (~119), via `server/src/util/text-match.ts` (`nameTokens`,
  `jaccard`); keep the same `nameScore < 0.34` floor + the gender/age factors
  from `scoreOne()` so the server agrees with what the client matcher would have
  picked.
- `server/src/routes/cast-link-prior.ts:appendAliases()` (~173) for the alias
  union; the `matchedFrom` / `voiceId` response shape (~137-163).
- Respect `notLinkedTo`; skip `unknown-male` / `unknown-female`; only run for
  **non-earliest** series books (the origin book has nothing prior). This
  mirrors `scripts/repair-series-reuse.mjs`, the validated end-state shape.

### Facet B — preserve continuity across reparse

In the reparse handler (`server/src/routes/book-state.ts:603-752`), instead of
unconditionally deleting `cast.json` (722-723), read it first and carry forward
per-character `matchedFrom` / `voiceId` / `voiceState:'reused'` / `aliases` for
characters that survive by id or name/alias, merging into the fresh analysis
output. The `src/store/cast-slice.ts:mergeCharacters` (71-104) preservation
pattern (already preserves tuned/locked voices) is the reference.

## Invariants to preserve

- OpenAPI unchanged — `matchedFrom` / `voiceId` / `voiceState` already exist.
- Never auto-link a `notLinkedTo` pair (intentional same-name-different-person,
  e.g. teenage vs adult Wren).
- Name matching can false-positive on coincidental same names — the 0.34 floor
  + gender/age factors mitigate; keep the score on `matchedFrom.confidence` so a
  low-confidence auto-link stays visible/overridable.
- Facet A runs only for non-earliest series books (same guard as the repair
  script).
- Client `applyVoiceMatches` stays as a fallback / ad-hoc re-match path — Facet
  A is additive, not a replacement.

## Test plan

### Automated coverage (when built)

- Server unit (`server/src/routes/analysis.test.ts` or a new `*.test.ts`) — a
  later-book analysis with a prior-book same-name character yields `matchedFrom`
  + unified `voiceId` on the new cast; a `notLinkedTo` pair is skipped; the
  earliest (origin) book gets no links.
- Server unit (`server/src/routes/book-state.test.ts`) — reparse preserves
  `matchedFrom` / `voiceId` / `voiceState:'reused'` / `aliases` for surviving
  characters; user-tuned/locked voices still survive.
- Frontend — existing `cast-slice.test.ts` `applyVoiceMatches` coverage stays
  green (the client path remains).

### Manual acceptance walkthrough

1. Analyse a later book in a series whose earlier books are confirmed → its
   recurring characters show "Reused" with `matchedFrom` pointing at the prior
   book, without opening the merge picker.
2. Reparse that book → the Reused badges + designed-voice continuity survive
   (don't revert to "Designed"/unlinked).

## Out of scope

- **Cross-SERIES** voice linking — that's backlog `srv-7`.
- Voice-embedding matching — the current matcher is name/attribute-based; this
  plan keeps that.
- The one-time repair scripts (`scripts/repair-series-reuse.mjs`,
  `repair-sample-cache-scope.mjs`) remain for already-confirmed historical data
  / cache; this plan makes them unnecessary for *future* analyses.

## Ship notes

**Facet A shipped 2026-05-30** on `feat/server-analysis-reuse-linking` (this
backlog-cleanup round, integration branch `integration/2026-05-30`):

- `cb65724` — `fix(server): denormalise reused qwen voice on auto-match write path` (`srv-14`). The cast PUT funnel (`server/src/routes/book-state.ts`) now denormalises `ttsEngine` + `overrideTtsVoices.qwen` onto any newly-reused character via the shared `resolveReusedVoiceFields`, so on-disk cast.json is self-complete without read-time hydration.
- `33cc87a` — `feat(server): auto-link cross-book reuse at analysis (plan 126 Facet A)`. New `server/src/workspace/series-reuse-link.ts:linkSeriesReuseAtAnalysis()` runs at the Phase-0b finalise site in `analysis.ts` (right after `dropEvidencelessCast`, before the cast.json persist), matching each character against prior **strictly-earlier** same-series books with the exported `voice-match.ts:scoreOne` (`nameScore < 0.34` floor + gender/age/attribute factors), stamping `matchedFrom`/unified `voiceId`/`voiceState:'reused'`, unioning aliases, and denormalising the bespoke voice. Guards: skips `unknown-male`/`unknown-female`, never auto-links a `notLinkedTo` pair, never overwrites an existing `matchedFrom`, never demotes a tuned/locked voice; the earliest series book + standalones get zero links. Wrapped in try/catch so a link error can't abort analysis. The client-side `applyVoiceMatches` path stays as an additive fallback.

**Facet B shipped 2026-06-05** (`srv-13`, branch
`feat/server-srv-13-reparse-reuse-preservation`, Closes #398). A full-surface
sweep of the cast-persistence paths turned up six adjacent continuity holes;
all fixed in one pass:

- **Reparse carryover.** The reparse handler still deletes `cast.json` (clean
  slate for chapter-keyed `chapterCast`/drift), but first snapshots the
  reuse/voice slice (`matchedFrom`/`voiceId`/`voiceState`/designed voice/
  `notLinkedTo`/`aliases`) to `cast-reuse-carryover.json`
  (`paths.ts:castReuseCarryoverJsonPath`). The analysis route's
  `readPriorCastForMerge` falls back to it when `cast.json` is absent (both the
  main stream and the chapter-retry path); a fresh `cast.json` then takes
  precedence (self-correcting, no resurrection); **Start fresh** deletes it.
- **Facet-A ordering bug.** `linkSeriesReuseAtAnalysis` scored against a fresh
  roster whose `notLinkedTo` was empty, so it could re-link a pair the user
  separated. `seedReuseGuardsFromPriorCast` now seeds `notLinkedTo`/`matchedFrom`
  onto the roster **before** the link pass (both sites).
- **`notLinkedTo`** added to `PRESERVED_VOICE_FIELDS`; **`aliases` unioned**
  (old ∪ fresh) instead of replaced in `mergeAnalysisResultWithExistingCast`.
- **Dropped-character rescue.** A voiced/reused character the fresh roster omits
  (transient analyzer miss) is carried forward instead of dropped, with a
  change-log breadcrumb (`voicedSurvivorsDropped`).
- **Chapter-retry Facet-A gap** (the SECOND Phase-0b finalise site —
  `runChapterCastSubset`) now runs the link pass, so a book completed solely via
  chapter-retry no longer persists an unlinked cast.json.
- **Frontend `cast-slice.ts`.** `mergeCharacters` carries `notLinkedTo` + unions
  `aliases`; `applyMerge` additionally carries
  `overrideTtsVoices`/`ttsEngine`/`voiceStyle`/`notLinkedTo` + unions `aliases`
  (the cast-merge response omits voice fields).

**Re-parse and waiting voices (#7007).** `cast-reuse-carryover.json` stays on disk after the analysis that places its voices, so its presence does not say that voices still wait. A note in `state.json`, `voicesWaiting`, does (owner decision 2026-12-31).

The rule:

- A re-parse that leaves voices waiting writes the note. The final write of an analysis removes it once `cast.json` has characters.
- While the note is there and neither file shows a row, the book counts as one that could not be read: a design or Keep that could touch a waiting voice is refused with "try again", the startup cleanup keeps every variant file, and an analysis stops and offers "Analyse without the saved voices".
- A book re-parsed by an older version gets the note from the library scan (`GET /api/library`, no other read). The scan adds or removes the note only when it read `state.json` itself, never from a backup. It is added when the book is unconfirmed, `cast.json` holds no character, and the waiting file has a row, is damaged or cannot be read.
- The library scan removes a note that sits beside a `cast.json` with characters. A book that was never analysed has no waiting file, gets no note and is not refused.

The limits:

- A book re-parsed by an older version is unprotected until the library has been listed once while its waiting file is in sight. If that book's cast was still confirmed (no such re-parse leaves it so), it gets no note.
- A `cast.json` that cannot be read counts as holding no character, so an unconfirmed book with an old waiting file can get the note for a while. The next scan that reads the cast removes it.
- Start fresh on a book with an old waiting file leaves no cast, so the next scan notes it until its cast is written.
- Voices that were lost before the note are not brought back.
- `state.json` and the waiting file both missing at once, or a `state.json` backup from before the re-parse served while the file is gone, leave nothing that says voices wait, and nothing is refused on their account.
- A `state.json` that is there but cannot be read, with the waiting file hidden: the note cannot be read either. A design of a character marked as having her own voice is refused; one of an unconfirmed character goes through and can overwrite a waiting voice, as before the note.

**Deliberately out of scope:** `matchedFrom` stays in `PRESERVED_VOICE_FIELDS`
(removing it would re-strip designed voices on re-analysis — the #518/plan-183
fix); the stage-1 shrink-refusal threshold is untouched (dropped-char rescue
covers the loss without risking false-positive refusals). Cross-series linking
is `srv-7`. **Live GPU acceptance owed** (reparse→re-analyse preserves badges/
voices/`notLinkedTo`; retry-path links; dropped-char rescue logged).
