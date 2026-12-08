---
status: active
shipped: null
owner: null
---

# Design full cast (bulk Qwen voice design)

> Status: active
> Key files: `src/views/cast.tsx`, `src/store/cast-design-slice.ts`, `src/store/cast-design-stream-middleware.ts`, `src/components/top-bar.tsx` (DesignPill), `src/components/layout.tsx`, `server/src/routes/cast-design.ts`, `server/src/tts/design-lock.ts`, `server/src/routes/qwen-voice.ts` (`designQwenVoiceForCharacter`)
> URL surface: `#/books/<id>/cast` (the button); the pill is global (top bar)
> OpenAPI ops: `POST /api/books/{id}/cast/design`, `GET …/cast/design/status`, `POST …/cast/design/pause` (SSE — not specced, per the analysis/generation precedent)
> Recycle resilience: a back-to-back bulk run hits sidecar recycles the single-design path rarely does — see `200-bulk-design-recycle-resilience.md` for the ride-out + restart-on-43 + config-handshake fixes that keep this job from halting on the first one.

## Benefit / Rationale

- **User:** one click on the Cast screen designs a bespoke Qwen voice for **every**
  "Needs voice" character, monitored from anywhere via a **third top-bar status pill**
  (beside Analysis and Generation) — replacing the one-character-at-a-time drawer grind.
- **Technical:** the per-character design path (`designQwenVoiceForCharacter`) is now an
  extractable, lock-guarded, GPU-fair core shared by the single-design route and the bulk
  job; the override write reuses the drawer's exact `applyOverrideToCastFiles` path.
- **Architectural:** introduces a per-book **design mutex** + a cross-operation **busy
  registry** (`design-lock.ts`) that serialize designs and make re-analysis ↔ bulk-design
  mutually exclusive — closing a pre-existing `cast.json` write-race that this feature
  would otherwise amplify.

## How it works

**Server (`cast-design.ts`)** owns an in-memory `Map<bookId, DesignJob>`. `POST …/cast/design`
both **starts** a job (body `{ characterIds, modelKey }`) and **re-subscribes** to an in-flight
one (bare body) — the job keeps running with zero subscribers so a browser reload re-attaches
and the pill resumes (the reload-resilience analysis does NOT actually have). The serial loop,
per character: re-read cast fresh → **freshness-skip** if already designed (never clobber a
manual design) → Gemini persona fallback (minimal-patch persist) → `designQwenVoiceForCharacter`
(under the per-book design lock + GPU semaphore, with ~6s heartbeats so the pill's 30s stall
heuristic doesn't trip) → persist the override via `applyOverrideToCastFiles` (series scope for a
series book, workspace scope for a standalone — the series filter skips standalones). Per-character
failures are recorded and the loop continues; a sidecar-down error aborts early.

**Frontend:** the Cast view dispatches `castDesignActions.designAllRequested`; the
`cast-design-stream-middleware` owns the single SSE (start + cold-boot resubscribe), translating
events into the `castDesign` slice and mirroring each `character_designed` into the cast slice so
rows flip "Needs voice" → "Designed" live. The layout computes a `designPill` (work-weighted
percent + inline stall check) → `summarizeStatus` → the compact Status pill + a "Design" section
in the status popover. The cold-boot probe (`layout.tsx`) calls `getCastDesignStatus` for the open
book and dispatches `resubscribe` when a job is live.

## Concurrency hardening (targeted)

- **Per-book design mutex** (`withDesignLock`) shared by the bulk loop AND the single-design
  route → two designs for the same stable `voiceId` can't corrupt the sidecar `.pt`/audition cache.
- **Mutual exclusion:** the bulk start 409s while analysis is live (and the single-design route
  409s while a bulk job is live, and also while an analysis (main or subset) is live, #5181, checked in the same synchronous span as its design claim, before any stream opens; the REST `design-voice` and `promote-voice` routes (Re-baseline, emotion variant, A/B compare and its Keep) refuse with the same 409 sentence, checked before their work; `promote-voice` sets no design flag, `design-voice` counts itself as a single design since #5182, below); the analysis start routes answer HTTP 409 with code `design_in_progress`
  before any stream opens while a bulk job OR any single voice design is live (the sentence names whichever kind it is); after the run ends re-analysis is allowed again, designed voices preserved. (Each start — analysis main/subset, bulk design, single design — claims its busy flag in the same synchronous span as its busy check, before any `await`, and releases it on every early exit, so a start that passes its check can no longer race another that registers later: #5154. This excludes a POST that joined a live run: a drawer design can start in the gap after that run ends (the drawer refuses only while an analysis is live), so a join that finds its run ended during its awaits starts nothing, because the stream's headers are flushed and the refusal cannot be a plain 409. It ends the stream with the `rejoin-miss` event, and the client's next POST is a plain start that meets the 409 `design_in_progress`; this narrows #3004's fall-through start for that case. The claim is keyed on the folder resolved before the awaits, and a rename can land during them, so a start re-keys its claim to the folder its lease names and, in the same synchronous span as its registration, checks for a live design there: if one is, it ends the stream with an `error` frame coded `book_busy` and starts nothing, and the client's next start meets the plain 409 `design_in_progress`.) Keyed on `bookDir` (the busy registry: ref-counted for analysis main+subset; for design, a bulk flag plus a count of live single designs). Both single-design routes count themselves into that state for their whole run (#5182): the drawer (`design-voice/stream`) and the REST `design-voice` route (Re-baseline, emotion variant, A/B compare), which marks one count in the same synchronous span as its checks and drops it in a `finally` on every exit. So a bulk start and a re-analysis start (main or subset) 409 while any single design runs. Single designs do not refuse each other: they queue on `withDesignLock` (the drawer still runs one drawer design per book, in its own slot). The state clears when the count returns to zero. The REST route, like the drawer route since #5181, 409s while an analysis (main or subset) is live, before it takes its count.
- **Freshness-skip + minimal-patch writes** shrink the generic lost-update window. A full
  `serializeCastMutation` across all 15 cast.json writers is an explicit **follow-up**, not here.
- **UI defense-in-depth:** the drawer's "Design a Qwen voice" button is disabled while a bulk run
  owns the book; the Cast button becomes Cancel for the running book and is disabled for another.

## Test coverage

- `src/store/cast-design-slice.test.ts` — reducer surface + cross-book guard + failure accumulation.
- `src/store/cast-design-stream-middleware.test.ts` — start/resubscribe, mirror-into-cast, serial
  order, failure-continues, settle+clear, re-entrancy.
- `src/components/top-bar.test.tsx` — `summarizeStatus` design rung + priority; `DesignPill` render.
- `src/views/cast.test.tsx` — button gating (Qwen + needs-voice), dispatch payload, Cancel state.
- `server/src/routes/cast-design.test.ts` — full SSE loop (real ffmpeg), series-scope persist,
  persona fallback, freshness-skip, failure-continues, mutual-exclusion 409s, status/pause/bare-idle.
- `server/src/tts/design-lock.test.ts` — mutex serialization + busy ref-counting.
- `server/src/routes/analysis.design-busy.test.ts` — analysis start (main + subset) while a bulk or single design is live → plain 409 `design_in_progress` naming the live kind; cast/state untouched; allowed after the run ends.
- `server/src/routes/analysis.design-claim-race.test.ts` — analysis start (main + subset) held mid-window by a gated await → a competing bulk design is refused; the claim is released on early exits.
- `server/src/routes/cast-design.claim-race.test.ts` — bulk start held mid-window by a gated await → a competing analysis, single design or second bulk start is refused; the claim is released on early exits.
- `server/src/routes/single-design.claim-race.test.ts` — drawer start held mid-window by a gated await → a competing bulk, analysis or second drawer start is refused; early exits release only its own claim and drawer slot.
- `server/src/routes/single-design.analysis-busy.test.ts` — analysis start (main + subset) held mid-window → a drawer design is refused with a plain 409, no sidecar call, `cast.json` untouched, no design claim leaked; a script review does not refuse it.
- `server/src/routes/qwen-voice.analysis-busy.test.ts` — analysis start (main + subset) held mid-window → REST `design-voice` (plain and preview) and `promote-voice` are refused with the same plain 409, no sidecar call, `cast.json` untouched; a script review does not refuse them.
- `server/src/routes/qwen-voice.design-busy-count.test.ts` — a REST `design-voice` held mid-design → a bulk start and an analysis start (main + subset) are refused with their 409 and allowed once it ends; two concurrent REST designs both succeed and the busy state holds until both end; a REST design is not refused while a drawer design runs (#5182).
- `e2e/design-full-cast.spec.ts` — confirm → ready cast (Qwen project) → click → pill "Designing"
  → rows flip to "Designed" → button clears.

## Ship notes

- Shipped: 2026-06-07 · commit `7f0d5f4b` (merge `e65961ab`, PR #637). Plan stays `active` —
  it flips to `stable` once the live-GPU acceptance below is signed off.
- **Live-GPU acceptance owed** (needs a Qwen project with weights + a Gemini key for persona-less
  chars): pill ticks + survives navigation; **reload mid-run resumes** the pill; rows flip; terminal
  "Designed N · M failed · K skipped" summary; series propagation to a sibling book; VRAM headroom
  across a long run (VoiceDesign 1.7B + resident Ollama is the plan-108 OOM); a 2nd-tab single design
  is serialized (no garbled audition); designed voices survive a re-analysis attempted mid-run (HTTP 409, code `design_in_progress`) and one accepted after the run has ended.

## Follow-ups

- Full `serializeCastMutation` across all cast.json writers (generic lost-update).
- Responsive coverage case for the Cast header button at phone/tablet (`e2e/responsive/coverage.spec.ts`).
