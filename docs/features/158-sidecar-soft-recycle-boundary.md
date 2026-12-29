---
status: active
shipped: null
owner: null
---

# 158 — Soft recycle at the chapter boundary (side-11 item 2)

> Status: active — code + tests landed; the soft threshold is set on this box's
> `server/.env` (`SIDECAR_RECYCLE_SOFT_MB=30000`, hard backstop `SIDECAR_RESTART_MB=35000`)
> and awaits a full-book live-GPU acceptance run before flipping `stable`.
> Key files: `server/tts-sidecar/main.py`, `server/src/routes/generation.ts`, `server/src/routes/sidecar-health.ts`, `server/src/tts/ensure-sidecar-loaded.ts`
> URL surface: none (sidecar runtime + server generation worker)
> OpenAPI ops: none (sidecar-internal `POST /recycle`, `GET /health` additive fields)

## Benefit / Rationale

- **User:** on a long Qwen book the leak-forced recycle (plan 143) currently fires
  at the HARD ceiling — late, after RTF has already degraded (1.0 → 2.4 as committed
  climbed 5 → 45 GB on the 2026-05-31 run) — and can drain mid-chapter. The soft
  recycle fires *earlier* (sustained RTF) and normally *between* chapters, or, when
  the flag goes up while a chapter renders, between two of its batches (#6728), so
  no synth is cut and completed lines are kept. Goal: a full book on one warm sidecar with no
  disruptive recycles and zero dropped chapters.
- **Technical:** decouples *when* the recycle happens (server picks a chapter
  boundary, or a gap between two batches mid-chapter) from *the metric that demands it* (committed-private crossing a soft
  threshold). The sidecar raises an advisory `recycle_pending` flag; the server
  triggers the actual recycle via a new `POST /recycle` that reuses the hard
  watchdog's drain→exit path verbatim.
- **Architectural:** the hard watchdog (`SIDECAR_RESTART_MB` → `os._exit(43)`) stays
  the **untouched backstop**. The soft path is purely additive and opt-in (default
  off), so production is a no-op until `SIDECAR_RECYCLE_SOFT_MB` is set.

## Architectural impact

- **New seams / extension points:**
  - Sidecar env `SIDECAR_RECYCLE_SOFT_MB` (default 0 = OFF) parsed by
    `_mem_recycle_soft_threshold_mb()`; pure decision `_should_soft_recycle()`.
  - Sidecar module flag `_recycle_pending` (advisory; never exits) set by the
    watchdog's new soft branch.
  - `/health` gains `recycle_pending: bool` + `committed_mb: float|None` (additive).
  - Sidecar `POST /recycle` — server-triggered clean recycle, delegates to
    `_schedule_recycle_exit()`, the drain→exit flow `_schedule_restart_exit()`
    also uses (idempotent via `_restart_scheduled`).
  - Server: `getSidecarRecyclePending()` + `triggerSidecarRecycle()` helpers in
    `generation.ts`; the chapter-loop boundary check and the `betweenBatches` hook on
    `synthesiseChapter` (#6728); `SIDECAR_ENGINES` is now
    exported from `ensure-sidecar-loaded.ts`.
  - The `/api/sidecar/health` proxy forwards `recyclePending` / `committedMb`.
- **Invariants preserved:** the watchdog hard branch is unchanged;
  `_should_soft_recycle` returns False at/above the hard ceiling so the two
  thresholds never race. The drain fence + `_inflight_synth` + readiness gate
  (plan 152, `READINESS_TIMEOUT_MS=210_000`) are reused, not modified.
- **Reversibility:** unset `SIDECAR_RECYCLE_SOFT_MB` (or set 0) → the soft path is
  inert; behaviour reverts to the plan-143 hard recycle exactly.
- **Migration story:** none — no on-disk shape change. Old sidecars omit the new
  `/health` fields → the proxy defaults them to `false` / `null`.

## Invariants to preserve

- `_should_soft_recycle(commit, soft, hard)` (`main.py`) = `soft>0 && commit>=soft &&
  !_should_restart(commit, hard)` — soft never fires at/above the hard ceiling.
- The watchdog's hard branch (`if _should_restart(...): _schedule_restart_exit(...); continue`)
  is evaluated **before** the soft branch and `continue`s, so a committed value over
  the hard ceiling can never also set `_recycle_pending`.
- `POST /recycle` delegates to `_schedule_recycle_exit`, guarded by
  `_restart_scheduled` → at most one self-exit regardless of repeat POSTs or a
  concurrent hard tick.
- The boundary check in `generation.ts` runs only for `SIDECAR_ENGINES`
  (`{qwen,kokoro,coqui}`), is skipped on abort, and is best-effort (a failing
  `/health` read or `/recycle` POST never throws into the generation path).
- The `/recycle` POST is awaited (3 s limit) before the chapter loop exits. When the
  sidecar answers in time, the 503 drain fence is up before the job's SSE closes; either
  way the next chapter's `ensureSidecarEngineReady` gate waits while `recycle_pending`
  is set.

5. Once the sidecar flags a soft recycle while a chapter renders, the server restarts it
   between two batches with nothing in flight, at most once per chapter, without spending
   the chapter's recovery budget; a later flag in the same chapter waits for the boundary.
   This replaces freeing an idle Qwen tier, which the tier rules of #6417 and the render
   lease of #4079 forbid (#6728). If `/recycle` is not accepted, the chapter carries on at
   once; that still uses up the chapter's one attempt. With auto-start off there is no
   mid-chapter restart, because the server would not start the engine again; the chapter
   finishes and the boundary check runs as before.
6. That mid-chapter restart stays off the supervisor's code-43 crash-loop streak
   (`setPlannedRecycle`, one-shot: cleared by any child exit or new spawn, withdrawn when
   the POST is not accepted). It cannot hide a restart storm: there is at most one uncounted
   restart per chapter, and chapter-boundary, manual `/recycle` and hard-limit exits still
   count. One limit: `/recycle` also answers 202 while a hard-limit restart is already
   draining, so a marked request landing in that drain leaves that exit uncounted.

## Test plan

### Automated coverage

- Pytest sidecar (`server/tts-sidecar/tests/test_memory.py`):
  - `test_recycle_soft_threshold_parsing` — default 0 / override / 0 / garbage → 0.
  - `test_should_soft_recycle` — soft≤commit<hard True; below soft / at-or-above hard
    / soft=0 all False.
  - `test_watchdog_sets_recycle_pending_below_hard` — one tick sets `_recycle_pending`,
    schedules no exit.
  - `test_watchdog_hard_ceiling_still_exits_when_soft_set` — over the hard ceiling the
    exit is scheduled and the soft flag is NOT also set (hard branch `continue`s).
  - `test_health_reports_recycle_pending` — `/health` carries `recycle_pending` +
    `committed_mb`; flipping the flag is reflected next poll.
  - `test_recycle_endpoint_schedules_clean_exit` — `POST /recycle` → 202 `recycling`,
    flips `_restart_pending`, fires exactly one exit, second POST is a no-op.
  - `test_recycle_endpoint_drains_inflight_before_exit` — holds the exit until
    `_inflight_synth` reaches 0.
- Vitest server (`server/src/routes/sidecar-health.test.ts`) — `/health` proxy
  forwards `recyclePending` / `committedMb`; defaults `false` / `null` for an older
  sidecar.
- Vitest server (`server/src/routes/generation-boundary-recycle.test.ts`) — fake
  sidecar: recycle_pending:true → `POST /recycle` fires after `chapter_complete`;
  false → probed but no recycle; cloud engine → neither probed nor recycled;
  failing `/health` → generation still completes, no recycle (best-effort).
- Vitest server (`server/src/tts/synthesise-chapter-between-batches.test.ts`, #6728) — the
  `betweenBatches` hook runs before every work item but the first, after the previous
  result landed; at width 2 it waits for the pool to drain and nothing starts while it
  runs; a plain error is logged and the chapter finishes; an `AbortError` or an abort
  during the hook starts no further item.
- Vitest server (`server/src/routes/generation-midchapter-recycle.test.ts`, #6728) —
  recycle and readiness wait before the next batch; once per chapter; none when
  `recycle_pending` is false; no probe for a cloud engine; a failing `/health` neither
  recycles nor fails the chapter; the recovery budget is left whole. Also: only the
  mid-chapter restart is marked as planned; a refused request is not waited for; Stop
  during the restart wait ends it; a flag raised after the first gap still restarts; none
  with auto-start off.
- Vitest server (`server/src/tts/sidecar-supervisor.test.ts`, #6728) — a planned restart
  stays off the code-43 streak, once; a withdrawn, spent or outdated marker does not.

### Manual acceptance walkthrough (USER-RUN, live GPU)

1. Clean reboot; start the sidecar warm on `:9000` with `SIDECAR_RECYCLE_SOFT_MB=30000`
   + `SIDECAR_RESTART_MB=35000`.
2. `GET :9000/health` → `recycle_pending:false`, `committed_mb` present.
3. Run a full Qwen book through the queue (single worker, `GEN_WORKERS=1`). Watch
   `tts.log` `sidecar memory:` + `/debug/memory`: committed climbs, crosses 30 GB →
   `recycle_pending` flips → mid-chapter the server POSTs `/recycle` between two batches
   (once per chapter); a flag raised after the last batch, or again in the same chapter,
   is acted on at the chapter boundary. The sidecar exits (code 43) and respawns, and the
   readiness gate rides it out.
   On an 8 GB card with Standard and Quality Qwen characters and a Kokoro fallback line
   (register row A159): no `breached the restart limit` and no `drain grace ... expired`
   line; if soft is crossed mid-chapter, the server log shows the mid-chapter restart line
   once, the sidecar restarts between two batches, and the chapter finishes with the lines
   made before the restart kept.
4. **Pass bar:** the book completes with the soft recycle firing **between** chapters or
   between two batches of one chapter (committed never reaches the 35 GB hard ceiling on a normal chapter), **zero
   dropped / re-rendered chapters**, no `chapter_failed`. The hard `code 43` watchdog
   is a no-show (backstop only).

## Out of scope

- **Eliminating the leak** (side-11 candidate 2 — fixed-shape batch padding). This
  plan is blast-radius mitigation; the leak itself stays open under `side-11`.
- **N≥2 workers:** at >1 worker a sibling chapter mid-synth gets drain-cut and
  re-rendered by srv-17c (recoverable, not dropped). The operative config is
  `GEN_WORKERS=1` (best for Qwen), where there is no sibling. A documented future
  upgrade gates the boundary recycle on global idle via the `inFlightByBook` map.
- **Frontend "recycling soon" indicator** — the additive `/health` fields make it
  cheap later, but no UI is shipped here.

## Ship notes

(Filled in when status flips to `stable` — pending the full-book live-GPU acceptance
run above. On a pass, note "recycle now a safety net, not load-bearing" per the
side-11 close condition and move this file to `docs/features/archive/`.)
